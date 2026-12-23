// @ton/core expects the Node global. Import this file before @ton/core.
import { Buffer } from 'buffer';

(globalThis as { Buffer?: typeof Buffer }).Buffer ??= Buffer;
