/**
 * A minimal memo instruction, inlined so the CLI does not pull `@solana-program/memo` into
 * the package's runtime dependencies. The memo program takes no accounts; its instruction
 * data is the raw UTF-8 memo.
 */
import { address, type Instruction } from '@solana/kit';

export const MEMO_PROGRAM_ADDRESS = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

export function getMemoInstructionLocal(memo: string): Instruction {
  return {
    data: new TextEncoder().encode(memo),
    programAddress: MEMO_PROGRAM_ADDRESS,
  };
}
