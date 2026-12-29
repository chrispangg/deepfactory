import type {
  UserQuestionAnswer,
  UserQuestionItem,
  UserQuestionOption,
} from "@deepagentsdk/factory-protocol";

export const MAX_USER_QUESTIONS = 4;
export const MIN_USER_QUESTION_OPTIONS = 2;
export const MAX_USER_QUESTION_OPTIONS = 4;
export const RECOMMENDED_SUFFIX = " (Recommended)";

const RECOMMENDED_MARK_SOURCE = "\\s*\\(recommended\\)";

function stripRecommendedMark(label: string): string {
  return label.replace(new RegExp(RECOMMENDED_MARK_SOURCE, "gi"), "").trim();
}

function hasRecommendedMark(label: string): boolean {
  return new RegExp(RECOMMENDED_MARK_SOURCE, "i").test(label);
}

/** Thrown when an AskUserQuestion call or an answer doesn't match the tool schema. */
export class UserQuestionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserQuestionValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, what: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new UserQuestionValidationError(`${what} must be a non-empty string.`);
  return text;
}

function optionalText(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

/**
 * Validates and normalizes the input of an AskUserQuestion call.
 *
 * Every question always ends with exactly one recommended option: its label is normalized to
 * end with ` (Recommended)` (for example `Option 1 (Recommended)`). If the agent marked none,
 * the first option becomes the recommended one, so questions never reach the user without one.
 */
export function normalizeUserQuestions(input: unknown): UserQuestionItem[] {
  const list =
    Array.isArray(input)
      ? input
      : isRecord(input) && Array.isArray(input.questions)
        ? input.questions
        : null;
  if (!list || list.length === 0) {
    throw new UserQuestionValidationError(
      "Field 'questions' must be a non-empty array of questions.",
    );
  }
  if (list.length > MAX_USER_QUESTIONS) {
    throw new UserQuestionValidationError(
      `Too many questions: at most ${MAX_USER_QUESTIONS} may be asked at once.`,
    );
  }

  return list.map((raw, index) => {
    const label = `questions[${index}]`;
    if (!isRecord(raw)) {
      throw new UserQuestionValidationError(`${label} must be an object.`);
    }
    const question = requiredText(raw.question, `${label}.question`);
    const header = optionalText(raw.header);
    const rawOptions = Array.isArray(raw.options) ? raw.options : null;
    if (!rawOptions) {
      throw new UserQuestionValidationError(`${label}.options must be an array.`);
    }
    if (
      rawOptions.length < MIN_USER_QUESTION_OPTIONS ||
      rawOptions.length > MAX_USER_QUESTION_OPTIONS
    ) {
      throw new UserQuestionValidationError(
        `${label}.options must have between ${MIN_USER_QUESTION_OPTIONS} and ${MAX_USER_QUESTION_OPTIONS} options.`,
      );
    }

    const parsedOptions = rawOptions.map((option, optionIndex) => {
      const optionLabel = `${label}.options[${optionIndex}]`;
      if (!isRecord(option)) {
        throw new UserQuestionValidationError(`${optionLabel} must be an object.`);
      }
      const rawLabel = requiredText(option.label, `${optionLabel}.label`);
      const description = optionalText(option.description);
      const explicitlyRecommended = option.recommended === true;
      const markedRecommended = hasRecommendedMark(rawLabel);
      const cleanLabel = stripRecommendedMark(rawLabel);
      if (!cleanLabel) {
        throw new UserQuestionValidationError(
          `${optionLabel}.label must contain text besides '${RECOMMENDED_SUFFIX.trim()}'.`,
        );
      }
      return {
        label: cleanLabel,
        ...(description ? { description } : {}),
        recommended: explicitlyRecommended || markedRecommended,
      };
    });

    const seen = new Set<string>();
    for (const option of parsedOptions) {
      const key = option.label.toLowerCase();
      if (seen.has(key)) {
        throw new UserQuestionValidationError(
          `${label}.options has more than one option labelled '${option.label}'.`,
        );
      }
      seen.add(key);
    }

    const recommendedIndex = Math.max(
      0,
      parsedOptions.findIndex((option) => option.recommended),
    );
    const options: UserQuestionOption[] = parsedOptions.map((option, optionIndex) => {
      const isRecommended = optionIndex === recommendedIndex;
      return {
        label: isRecommended ? `${option.label}${RECOMMENDED_SUFFIX}` : option.label,
        ...(option.description ? { description: option.description } : {}),
        ...(isRecommended ? { recommended: true } : {}),
      };
    });

    return {
      ...(header ? { header } : {}),
      question,
      ...(raw.multiSelect === true ? { multiSelect: true } : {}),
      options,
    };
  });
}

function matchOption(options: UserQuestionOption[], value: string): string | undefined {
  const wanted = value.trim().toLowerCase();
  return options.find((option) => {
    const label = option.label.trim().toLowerCase();
    return (
      label === wanted ||
      stripRecommendedMark(option.label).toLowerCase() === stripRecommendedMark(value).toLowerCase()
    );
  })?.label;
}

function toSelected(options: UserQuestionOption[], raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  const selected: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    const label = matchOption(options, value.trim());
    if (!label) {
      throw new UserQuestionValidationError(
        `'${value.trim()}' is not one of the question's options: ${options
          .map((option) => `'${option.label}'`)
          .join(", ")}.`,
      );
    }
    if (!selected.includes(label)) selected.push(label);
  }
  return selected;
}

export interface RawUserQuestionAnswer {
  question?: unknown;
  header?: unknown;
  selected?: unknown;
  answer?: unknown;
  other?: unknown;
  text?: unknown;
}

/**
 * Validates a user's answers to a question record's prompts and turns them into the stored
 * answer list. Accepts either an array of answer objects (matched by question/header or, when
 * unlabelled, by position) or a map from question/header to an answer string or label list.
 */
export function parseUserQuestionAnswers(
  questions: UserQuestionItem[],
  input: unknown,
): UserQuestionAnswer[] {
  if (input === undefined || input === null) {
    throw new UserQuestionValidationError("Field 'answers' is required.");
  }

  const entries: Array<{ key?: string; raw: RawUserQuestionAnswer }> = [];
  if (Array.isArray(input)) {
    for (const value of input) {
      if (!isRecord(value)) {
        throw new UserQuestionValidationError("Each answer must be an object.");
      }
      entries.push({ raw: value as RawUserQuestionAnswer });
    }
  } else if (isRecord(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (Array.isArray(value)) {
        entries.push({ key, raw: { selected: value } });
      } else {
        entries.push({ key, raw: { answer: value } });
      }
    }
  } else {
    throw new UserQuestionValidationError(
      "Field 'answers' must be an array of answers or a map of question to answer.",
    );
  }

  return questions.map((item, index) => {
    const entry =
      entries.find(
        ({ key, raw }) =>
          (typeof raw.question === "string" && raw.question.trim() === item.question) ||
          (item.header !== undefined &&
            ((typeof raw.header === "string" && raw.header.trim() === item.header) ||
              key === item.header)) ||
          (key !== undefined && key === item.question),
      ) ?? (entries.length === questions.length ? entries[index] : undefined);

    if (!entry) {
      const label = item.header ? `${item.header}: ${item.question}` : item.question;
      throw new UserQuestionValidationError(`Question '${label}' has no answer.`);
    }

    const raw = entry.raw;
    let selected = toSelected(item.options, raw.selected);
    let other = optionalText(raw.other);

    const answerText =
      optionalText(raw.answer) ?? (raw.selected === undefined ? optionalText(raw.text) : undefined);
    if (answerText !== undefined) {
      const matched = matchOption(item.options, answerText);
      if (matched) {
        if (!selected.includes(matched)) selected = [...selected, matched];
      } else {
        other = other ? `${other}; ${answerText}` : answerText;
      }
    }

    if (!item.multiSelect && selected.length > 1) {
      throw new UserQuestionValidationError(
        `Question '${item.question}' accepts only one selected option.`,
      );
    }

    const text = [selected.join(", "), other].filter(Boolean).join("; ");
    if (!text) {
      throw new UserQuestionValidationError(
        `Question '${item.question}' must have a selected option or a written answer.`,
      );
    }
    return {
      ...(item.header ? { header: item.header } : {}),
      question: item.question,
      selected,
      ...(other ? { other } : {}),
      text,
    };
  });
}
