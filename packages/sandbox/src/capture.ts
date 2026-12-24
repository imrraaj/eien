import type { ExecResult } from "./types.ts";

const HALF_CAPTURE_BYTES = 524_288;

/**
 * Collects a command's output without letting it fill the host's memory: about 1 MB, half from the
 * start and half from the end. How much of that the model sees is up to the agent.
 */
export class OutputCapture {
    private readonly head: Array<Buffer> = [];
    private headBytes = 0;
    private tail: Array<Buffer> = [];
    private tailBytes = 0;
    private droppedBytes = 0;

    push(chunk: Buffer): void {
        const first = chunk.subarray(0, HALF_CAPTURE_BYTES - this.headBytes);
        if (first.length > 0) {
            this.head.push(first);
        }
        this.headBytes += first.length;

        const rest = chunk.subarray(first.length);
        if (rest.length === 0) {
            return;
        }
        this.tail.push(rest);
        this.tailBytes += rest.length;
        // Trim only once a whole budget is over, so each byte is copied a bounded number of times.
        if (this.tailBytes > 2 * HALF_CAPTURE_BYTES) {
            this.trimTail();
        }
    }

    private trimTail(): void {
        const excess = this.tailBytes - HALF_CAPTURE_BYTES;
        if (excess <= 0) {
            return;
        }
        this.tail = [Buffer.from(Buffer.concat(this.tail).subarray(excess))];
        this.tailBytes -= excess;
        this.droppedBytes += excess;
    }

    finish(): Pick<ExecResult, "output" | "truncated"> {
        this.trimTail();
        const gap = this.droppedBytes > 0 ? [Buffer.from(`\n\n… [${this.droppedBytes} bytes dropped] …\n\n`)] : [];
        return {
            output: Buffer.concat([...this.head, ...gap, ...this.tail]).toString("utf8"),
            truncated: this.droppedBytes > 0,
        };
    }
}
