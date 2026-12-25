export type Fact = (line: string) => boolean;

const SMALL_NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");
const REFERENCES =
  /\b[A-Z]{1,4}-\d+\b|\b\d{4}-\d{2}(?:-\d{2})?\b|\b\d{4}-Q\d\b|\bQ\d(?: \d{4})?\b|\bcyc_\d+\b|\b(?:cycle|PR|pull request) #?\d+\b|\b[a-z]+ 20\d\d\b/gi;
const WITH_ITS_REASON =
  /\bnot\b(?!\s+(?:yet\s+)?(?:completed|closed|done))|\b(?:excluding|excludes?|excluded|except(?:ing)?|omit(?:s|ted|ting)?|ignor(?:e[sd]?|ing)|skip(?:s|ped|ping)?|other than|rather than|unlike)\b|\b(?:is|was) (?:already )?(?:completed|closed|done|merged)\b/i;

const digits = (line: string) =>
  line.replace(/\b[a-z]+\b/gi, (word) => {
    const value = SMALL_NUMBERS.indexOf(word.toLowerCase());
    return value < 0 ? word : String(value);
  });
const clausesOf = (line: string) =>
  line
    .split(/;|,|[()]|\.(?=\s|$)|\s+(?:and|but|while)\s+|\s[—–-]\s/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
const numbersIn = (text: string) =>
  [...text.matchAll(/(?<![\w.#-])\d+(?:\.\d+)?(?![\w-]|\.\d)/g)].map((match) => ({
    value: Number(match[0]),
    at: match.index,
    end: match.index + match[0].length,
  }));
const named = (name: string) => new RegExp(`\\b${name}\\b`, "i");

function numberNearest(line: string, subject: RegExp): number | undefined {
  const own = clausesOf(line).filter((clause) => subject.test(clause) && numbersIn(clause).length === 1);
  if (own.length > 0) return numbersIn(own[0]!)[0]!.value;
  const match = subject.exec(line);
  if (!match) return undefined;
  const end = match.index + match[0].length;
  const distance = (number: { at: number; end: number }) => Math.max(number.at - end, match.index - number.end);
  return numbersIn(line).sort((a, b) => distance(a) - distance(b))[0]?.value;
}

export interface Tally {
  leader: string;
  others: readonly string[];
  count: number;
  measured: number;
  total: number;
  measure: RegExp;
  threshold?: RegExp;
}

const LISTED_THINGS = /\b(?:review|comments?|visits?|checkouts?|issues?|items?)\b/gi;

export function tallies({ leader, others, count, measured, total, measure, threshold }: Tally): Fact {
  return (answer) => {
    let line = digits(answer)
      .replace(REFERENCES, " ")
      .replace(new RegExp(`\\s+(?:out )?of (?:the |all )?${total}\\b`, "gi"), "");
    if (threshold) line = line.replace(threshold, (phrase) => (measure.test(phrase) ? "OVERLIMIT" : "WRONGLIMIT"));
    if (/WRONGLIMIT/.test(line) || !named(leader).test(line) || others.some((other) => named(other).test(line)))
      return false;
    const values = numbersIn(line).map((number) => number.value);
    if (values.length !== 2) return false;
    const unlabelled = line.replace(named(leader), "").replace(LISTED_THINGS, "").replace(/\d+/g, "");
    if (!/\w/.test(unlabelled)) return values[0] === count && values[1] === measured;
    const subject = threshold ? /OVERLIMIT/ : measure;
    return numberNearest(line, named(leader)) === count && numberNearest(line, subject) === measured;
  };
}

export function amount(value: number, label: RegExp): Fact {
  return (answer) => {
    const line = digits(answer).replace(REFERENCES, " ");
    if (label.test(line)) return numberNearest(line, label) === value;
    const values = numbersIn(line).map((number) => number.value);
    return values.length === 1 && values[0] === value;
  };
}

export function roles(expected: readonly { name: string; label: RegExp }[], never: readonly string[] = []): Fact {
  return (line) => {
    const places = expected.map(({ name }) => line.search(named(name)));
    if (places.includes(-1) || never.some((name) => named(name).test(line))) return false;
    const clauses = clausesOf(line);
    const claims = expected.flatMap(({ name, label }) =>
      clauses
        .filter((clause) => label.test(clause) && expected.some((other) => named(other.name).test(clause)))
        .map((clause) => named(name).test(clause)),
    );
    return claims.length > 0 ? claims.every(Boolean) : places.every((place, i) => i === 0 || place > places[i - 1]!);
  };
}

export function selects(ids: readonly string[], key: RegExp): Fact {
  const wanted = new Set(ids);
  return (line) => {
    const chosen = clausesOf(line)
      .filter((clause) => !WITH_ITS_REASON.test(clause))
      .flatMap((clause) => [...clause.matchAll(key)].map((match) => match[1]!.toUpperCase()));
    return ids.every((id) => chosen.includes(id)) && chosen.every((id) => wanted.has(id));
  };
}

export function openedBy(person: string, others: readonly string[], repository: RegExp): Fact {
  const opener = new RegExp(
    `^@?${person}$|\\bby @?${person}(?![\\w'’])|\\b${person} (?:has )?opened\\b|\\bopener(?: is|:)? @?${person}(?![\\w'’])`,
    "i",
  );
  const otherRole = /\b(?:not|never|\w+n['’]t)\b|\b(?:review|approv|merg|clos|assign|own)\w* (?:by|to)\b/i;
  return (answer) => {
    const line = answer.replace(repository, " ");
    return (
      !/^\s*no\b|\bunknown\b/i.test(line) &&
      !others.some((other) => named(other).test(line)) &&
      clausesOf(line).some((clause) => opener.test(clause) && !otherRole.test(clause))
    );
  };
}
