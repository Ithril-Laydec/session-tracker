import { isExitIntent, type ExitIntent } from "./lifecycle"

export interface ExitCommandOptions {
  close(intent: ExitIntent): Promise<void | boolean>
  usage: string
  error?(message: string): void
  unboundCode?: number
}

/** The same argument validation/error boundary serves standalone and shared client commands. */
export async function runExitCommand(
  args: readonly string[],
  options: ExitCommandOptions,
): Promise<number> {
  try {
    if (args.length !== 1 || !isExitIntent(args[0]))
      throw new Error(options.usage)
    return (await options.close(args[0])) === false
      ? (options.unboundCode ?? 1)
      : 0
  } catch (failure) {
    const error = options.error ?? ((text) => process.stderr.write(text))
    error(
      `Session tracker: ${failure instanceof Error ? failure.message : "No se pudo guardar el estado"}\n`,
    )
    return 1
  }
}
