// Compiles the contract and prints the code hash, to compare with what is deployed.
import { compile } from '../lib/compile.ts';

const code = await compile('exchange.tolk');
await compile('test-jetton/wallet.tolk');
await compile('test-jetton/minter.tolk');
console.log('code hash:', code.hash().toString('hex'));
console.log('code size, bytes:', code.toBoc().length);
