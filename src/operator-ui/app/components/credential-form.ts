import { Mount } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import type { UiCredentialBinding, UiSecretSource } from "../../model.js";
import type { CandidateHandle, CredentialBinding, CredentialBody } from "../services/controller.js";
import { OperatorController } from "../services/controller.js";
import { SegmentedControl } from "./parts.js";

export type Verify = "test" | "skip";

export type Submission =
  | { readonly _tag: "Held"; readonly candidate: CandidateHandle }
  | { readonly _tag: "Refused"; readonly copy: string };

/** The single-value slot's one field, as the route names it. */
const SINGLE_FIELD = "value";

const NO_SOURCE = "";

const SubmitArgs = {
  connector: Schema.String,
  fields: Schema.Array(Schema.String),
  references: Schema.Record(Schema.String, Schema.String),
};
type SubmitArgs = {
  readonly connector: string;
  readonly fields: ReadonlyArray<string>;
  /** The source each field in reference mode is bound to, by field name. */
  readonly references: Readonly<Record<string, string>>;
};

const referenceId = (connector: string, index?: number) =>
  index === undefined ? `credential-reference-${connector}` : `credential-reference-${connector}-${index}`;

export const credentialSubmissions = (
  button: EventTarget,
  hold: (body: CredentialBody) => CandidateHandle,
  read: (id: string) => string,
  initial: SubmitArgs,
  changes: Stream.Stream<SubmitArgs>,
) =>
  Stream.callback<Submission>((queue) =>
    Effect.gen(function* () {
      let args = initial;
      yield* Stream.runForEach(changes, (next) => Effect.sync(() => (args = next))).pipe(Effect.forkScoped);
      const submit = (): Submission => {
        const { connector, fields, references } = args;
        const bound = (name: string, index?: number): CredentialBinding | null => {
          const source = Object.hasOwn(references, name) ? references[name] : undefined;
          if (source === undefined) return null;
          return { source, reference: read(referenceId(connector, index)).trim() };
        };
        const unchosen = Object.entries(references).some(
          ([name, source]) => source === NO_SOURCE && (fields.length ? fields.includes(name) : name === SINGLE_FIELD),
        );
        if (unchosen) return { _tag: "Refused", copy: "Choose a source for every reference before saving." };
        if (!fields.length) {
          const binding = bound(SINGLE_FIELD);
          if (binding)
            return binding.reference
              ? { _tag: "Held", candidate: hold({ binding }) }
              : { _tag: "Refused", copy: "Enter a reference before saving." };
          const value = read(`credential-input-${connector}`).trim();
          return value
            ? { _tag: "Held", candidate: hold({ value }) }
            : { _tag: "Refused", copy: "Paste a credential before saving." };
        }
        const values: Record<string, string> = {};
        const bindings: Record<string, CredentialBinding> = {};
        for (const [index, name] of fields.entries()) {
          const binding = bound(name, index);
          const value = binding ? binding.reference : read(`credential-input-${connector}-${index}`).trim();
          if (!value) return { _tag: "Refused", copy: "Fill every field before saving." };
          if (binding) bindings[name] = binding;
          else values[name] = value;
        }
        return {
          _tag: "Held",
          candidate: hold(Object.keys(bindings).length ? { values, bindings } : { values }),
        };
      };
      const onClick = () => void Queue.offerUnsafe(queue, submit());
      yield* Effect.acquireRelease(
        Effect.sync(() => button.addEventListener("click", onClick)),
        () => Effect.sync(() => button.removeEventListener("click", onClick)),
      );
    }),
  );

export const readField = (id: string) => {
  const field = document.getElementById(id);
  return field instanceof HTMLInputElement ? field.value : "";
};

export const SubmitCredential = Mount.makeStream(
  "SubmitCredential",
  { args: SubmitArgs },
  (button: HTMLElement, initial, changes) =>
    Stream.unwrap(
      OperatorController.useSync((controller) =>
        credentialSubmissions(button, controller.holdCredentialCandidate, readField, initial, changes),
      ),
    ),
);

const WatchCredentialEdits = Mount.makeStream("WatchCredentialEdits", { args: {} }, (form: HTMLElement) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onInput = () => void Queue.offerUnsafe(queue, undefined);
        form.addEventListener("input", onInput);
        return onInput;
      }),
      (onInput) => Effect.sync(() => form.removeEventListener("input", onInput)),
    ),
  ),
);

export interface CredentialFormSlot {
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly testable?: boolean | undefined;
  readonly binding?: UiCredentialBinding | undefined;
  readonly secretSources?: ReadonlyArray<UiSecretSource> | undefined;
  readonly fields?:
    | ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly description?: string | undefined;
        readonly placeholder?: string | undefined;
        readonly inputType?: "email" | "password" | "text" | undefined;
        readonly binding?: UiCredentialBinding | undefined;
      }>
    | undefined;
}

/**
 * The fields that open in reference mode, and their source: each bound
 * field, on its own source while the deployment still configures it and on
 * no source when it does not. Nothing when the slot offers no sources.
 */
export const initialReferences = (credential: CredentialFormSlot): Record<string, string> => {
  const sources = credential.secretSources ?? [];
  if (!sources.length) return {};
  const pick = (binding: UiCredentialBinding) =>
    sources.some((source) => source.id === binding.source) ? binding.source : NO_SOURCE;
  const fields = credential.fields ?? [];
  if (!fields.length) return credential.binding ? { [SINGLE_FIELD]: pick(credential.binding) } : {};
  return Object.fromEntries(fields.flatMap((field) => (field.binding ? [[field.name, pick(field.binding)]] : [])));
};

/** The source a field switched to reference mode starts on. */
const defaultSource = (credential: CredentialFormSlot, field: string): string | null => {
  const sources = credential.secretSources ?? [];
  const binding =
    field === SINGLE_FIELD && !credential.fields?.length
      ? credential.binding
      : credential.fields?.find((candidate) => candidate.name === field)?.binding;
  if (binding) return sources.some((source) => source.id === binding.source) ? binding.source : NO_SOURCE;
  return sources[0]?.id ?? null;
};

type Mode = "value" | "reference";

const ReferenceInputs = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly label: string;
    readonly sources: ReadonlyArray<UiSecretSource>;
    readonly source: string;
    readonly binding: UiCredentialBinding | undefined;
    readonly describedBy?: string | undefined;
    readonly pick: (source: string) => M;
  },
) => {
  const scheme = options.sources.find((source) => source.id === options.source)?.scheme;
  const unchosen = options.source === NO_SOURCE;
  const removed = options.binding && !options.sources.some((source) => source.id === options.binding!.source);
  return h.div
    .key("reference")
    .class("credential-reference")
    .children(
      h.select
        .key("source")
        .attr("id", `${options.id}-source`)
        .attr("aria-label", `${options.label} source`)
        .value(options.source)
        .on("change", ({ value }) => options.pick(value))
        .children(
          unchosen
            ? h.option
                .key(NO_SOURCE)
                .attr("value", NO_SOURCE)
                .children(removed ? `${options.binding!.source} (not configured)` : "Choose a source")
            : null,
          ...options.sources.map((source) => h.option.key(source.id).attr("value", source.id).children(source.title)),
        ),
      h.input
        .key("input")
        .attr("id", options.id)
        .attr("type", "text")
        .attr("aria-label", `${options.label} reference`)
        .attr("aria-describedby", options.describedBy)
        .attr("data-credential-reference", "true")
        .attr("value", options.binding?.source === options.source ? options.binding.reference : undefined)
        .attr("placeholder", scheme ? `${scheme}:…` : "Reference")
        .attr("autocomplete", "off")
        .attr("autocapitalize", "none")
        .attr("spellcheck", "false"),
    );
};

export const CredentialForm = <M>(
  h: Html.H<M>,
  options: {
    readonly connector: string;
    readonly credential: CredentialFormSlot;
    readonly busy: boolean;
    readonly untested: boolean;
    readonly held: (candidate: CandidateHandle, verify: Verify) => M;
    readonly refused: (copy: string) => M;
    readonly cancel: M;
    readonly edited?: M | undefined;
    /** Fields in reference mode and their source; see `initialReferences`. */
    readonly references?: Readonly<Record<string, string>> | undefined;
    /** A field switched to a source, or back to a value with `null`. */
    readonly switched?: ((field: string, source: string | null) => M) | undefined;
  },
) => {
  const { connector, credential, busy } = options;
  const testable = credential.testable === true;
  const fields = credential.fields ?? [];
  const names = fields.map((field) => field.name);
  const sources = options.switched ? (credential.secretSources ?? []) : [];
  const references = sources.length ? (options.references ?? {}) : {};
  const sourceOf = (field: string) => (Object.hasOwn(references, field) ? references[field] : undefined);
  const inputId = `credential-input-${connector}`;
  const submitted = (verify: Verify) =>
    SubmitCredential({ connector, fields: names, references }).pipe(
      Mount.map((submission) =>
        submission._tag === "Held" ? options.held(submission.candidate, verify) : options.refused(submission.copy),
      ),
    );
  const modeSwitch = (field: string, label: string) => {
    const switched = options.switched;
    if (!sources.length || !switched) return null;
    return SegmentedControl<M, Mode>(h, {
      label: `How to supply ${label}`,
      value: sourceOf(field) === undefined ? "value" : "reference",
      options: [
        { value: "value", label: "Value" },
        { value: "reference", label: "Reference" },
      ],
      select: (mode) =>
        switched(field, mode === "value" ? null : (sourceOf(field) ?? defaultSource(credential, field))),
    })
      .key("mode")
      .attr("data-credential-mode", field);
  };
  const reference = (
    field: string,
    id: string,
    label: string,
    binding: UiCredentialBinding | undefined,
    describedBy?: string,
  ) => {
    const source = sourceOf(field);
    const switched = options.switched;
    return source === undefined || !switched
      ? null
      : ReferenceInputs(h, {
          id,
          label,
          sources,
          source,
          binding,
          describedBy,
          pick: (next) => switched(field, next),
        });
  };
  const single = () => {
    const bound = reference(SINGLE_FIELD, referenceId(connector), credential.label, credential.binding);
    return [
      modeSwitch(SINGLE_FIELD, credential.label),
      ...(bound
        ? [bound]
        : [
            h.label.key("label").class("visually-hidden").attr("for", inputId).children(credential.label),
            h.input
              .key("input")
              .attr("id", inputId)
              .attr("type", "password")
              .attr("aria-label", credential.label)
              .attr("placeholder", credential.placeholder || "Paste credential")
              .attr("autocomplete", "new-password")
              .attr("autocapitalize", "none")
              .attr("spellcheck", "false"),
          ]),
    ];
  };
  const form = h.div.key("credential-form").class("credential-form").attr("data-credential-form", connector);
  const edited = options.edited;
  const watched =
    testable && options.untested && edited !== undefined
      ? form.onMount(WatchCredentialEdits({}).pipe(Mount.map(() => edited)))
      : form;
  return watched.children(
    fields.length === 0
      ? single()
      : h.div
          .key("fields")
          .class("credential-fields")
          .children(
            fields.map((field, index) => {
              const id = `${inputId}-${index}`;
              const kind = field.inputType ?? "password";
              const describedBy = field.description ? `${id}-description` : undefined;
              const bound = reference(
                field.name,
                referenceId(connector, index),
                field.label,
                field.binding,
                describedBy,
              );
              const mode = modeSwitch(field.name, field.label);
              return h.div
                .key(field.name)
                .class("credential-field")
                .attr("data-credential-field", field.name)
                .children(
                  mode
                    ? h.div
                        .key("head")
                        .class("credential-field-head")
                        .children(
                          h.label.attr("for", bound ? referenceId(connector, index) : id).children(field.label),
                          mode,
                        )
                    : h.label.key("label").attr("for", id).children(field.label),
                  field.description
                    ? h.p.key("description").class("meta").attr("id", `${id}-description`).children(field.description)
                    : null,
                  bound ??
                    h.input
                      .key("input")
                      .attr("id", id)
                      .attr("aria-describedby", describedBy)
                      .attr("type", field.inputType || "password")
                      .attr("placeholder", field.placeholder || field.label)
                      .attr("autocomplete", kind === "password" ? "new-password" : "off")
                      .attr("autocapitalize", "none")
                      .attr("spellcheck", "false"),
                );
            }),
          ),
    h.div
      .key("actions")
      .class("actions")
      .children(
        h.button
          .key("save")
          .class("btn", "primary")
          .attr("type", "button")
          .disabled(busy)
          .onMount(submitted(testable ? "test" : "skip"))
          .children(busy ? (testable ? "Testing…" : "Saving…") : testable ? "Test and save" : "Save"),
        testable && options.untested
          ? h.button
              .key("untested")
              .class("btn")
              .attr("type", "button")
              .attr("data-save-untested", connector)
              .disabled(busy)
              .onMount(submitted("skip"))
              .children("Save without testing")
          : null,
        h.button
          .key("cancel")
          .class("btn", "quiet")
          .attr("type", "button")
          .disabled(busy)
          .on("click", options.cancel)
          .children("Cancel"),
      ),
  );
};
