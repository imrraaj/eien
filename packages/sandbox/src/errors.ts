import { TaggedError } from "better-result";

/** A copy, or a helper command inside the sandbox, failed. */
export class CommandFailed extends TaggedError("CommandFailed")<{
    exitCode: number;
    output: string;
    message: string;
}> {}

/** `CommandFailed` from a non-zero exit, using the command's output as the message when it has one. */
export function commandFailed(exitCode: number, output: string, fallback: string): CommandFailed {
    return new CommandFailed({ exitCode, output, message: output.trim() || `${fallback} (exit ${exitCode})` });
}
