import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {readFileSync, openSync, readSync, closeSync, appendFileSync, createReadStream, createWriteStream, statSync} from 'node:fs';
import {pipeline} from 'node:stream/promises';

const [operation, keyPath, input, output] = process.argv.slice(2);
const hex = readFileSync(keyPath,'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(hex)) throw Error('Invalid recovery key');
const key = Buffer.from(hex,'hex');
const destination = createWriteStream(output,{flags:'wx',mode:0o600});
if (operation === 'seal') {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key,nonce);
  destination.write(nonce);
  await pipeline(createReadStream(input),cipher,destination);
  appendFileSync(output,cipher.getAuthTag());
} else if (operation === 'open') {
  const size = statSync(input).size;
  if (size <= 28) throw Error('Invalid backup size');
  const file = openSync(input,'r');
  const nonce = Buffer.alloc(12), tag = Buffer.alloc(16);
  try {
    readSync(file,nonce,0,12,0);
    readSync(file,tag,0,16,size-16);
  } finally { closeSync(file); }
  const decipher = createDecipheriv('aes-256-gcm',key,nonce);
  decipher.setAuthTag(tag);
  // Only the caller's private temporary directory is used until authentication succeeds.
  await pipeline(createReadStream(input,{start:12,end:size-17}),decipher,destination);
} else throw Error('Invalid backup operation');
