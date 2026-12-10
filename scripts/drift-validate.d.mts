export function driftRecordProblems(
  record: unknown,
  name: string,
  options?: { today?: string; recording?: boolean },
): string[];

export function generatedProblems(record: unknown, options?: { kind?: string; files?: readonly string[] }): string[];
export function supplementalDocument(pin: unknown): string | undefined;
export function validSupplementalPin(pin: unknown): boolean;
export function validOpenApiComposition(source: unknown): boolean;

export function checkView(record: unknown, check: unknown, options?: { catalog?: unknown; today?: string }): any;
