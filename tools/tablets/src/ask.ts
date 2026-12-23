import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';
import { Problem } from './problem.ts';

export interface Question {
  text: string;
  /** What Enter alone answers; without it, Enter asks again. */
  otherwise?: string;
  /** Don't show what is typed. */
  hidden?: boolean;
  /** What is wrong with an answer, or null. */
  wrong?: (answer: string) => string | null;
}

/** Asks questions in the terminal, or reads the answers from piped lines. */
export class Asker {
  private readonly rl: Interface;
  private readonly lines: AsyncIterator<string>;
  private hidden = false;

  constructor() {
    const terminal = process.stdin.isTTY === true;
    // readline echoes what is typed to its output, so a hidden answer is kept from that.
    const echo = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (!this.hidden) process.stdout.write(chunk);
        done();
      },
    });
    this.rl = createInterface({ input: process.stdin, output: echo, terminal });
    this.rl.on('SIGINT', () => process.exit(130));
    this.lines = this.rl[Symbol.asyncIterator]();
  }

  async ask({ text, otherwise, hidden = false, wrong }: Question): Promise<string> {
    for (;;) {
      process.stdout.write(`${text}${otherwise ? ` [${otherwise}]` : ''}: `);
      this.hidden = hidden;
      const next = await this.lines.next();
      this.hidden = false;
      if (hidden || !process.stdin.isTTY) process.stdout.write('\n');
      if (next.done) throw new Problem('No answer. Run the command in a terminal, with -it.');
      // A password may start or end with a space.
      const answer = (hidden ? next.value : next.value.trim()) || otherwise;
      const problem = answer === undefined ? 'An answer is needed.' : wrong?.(answer);
      if (!problem) return answer!;
      console.log(`  ${problem}`);
    }
  }

  close(): void {
    this.rl.close();
  }
}
