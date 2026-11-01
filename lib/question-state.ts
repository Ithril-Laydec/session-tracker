import { record } from "./model"

/** Identifiers and completion semantics only; never question or answer contents. */
export interface PendingQuestion {
  id: string
  async: boolean
}
export function isPendingQuestions(value: unknown): value is PendingQuestion[] {
  return (
    Array.isArray(value) &&
    value.every(
      (question) =>
        record(question) &&
        typeof question.id === "string" &&
        !!question.id &&
        typeof question.async === "boolean",
    )
  )
}
export function questionStarted(
  previous: readonly PendingQuestion[],
  question: PendingQuestion,
): PendingQuestion[] {
  return [...previous.filter((entry) => entry.id !== question.id), question]
}
export function questionAnswered(
  previous: readonly PendingQuestion[],
  id: string,
): PendingQuestion[] {
  return previous.filter((question) => question.id !== id)
}
