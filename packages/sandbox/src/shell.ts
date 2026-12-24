/** Quote a string for safe use in a POSIX shell command. */
export function shellQuote(value: string): string {
    return `'${value.replaceAll("'", `'\\''`)}'`;
}
