import {readFile,stat} from 'node:fs/promises';
import {z} from 'zod';
import {EdgeAccountError,limits,parsed,utc} from './contracts.js';
const responseSchema=z.object({version:z.literal(1),bundle:z.string().min(1).max(limits.bundle),summary:z.object({store_id:z.uuid(),store_name:z.string().min(1).max(120),employee_count:z.number().int().min(0).max(1000),role_count:z.number().int().min(0).max(1000),offline_until:utc}).strict()}).strict();
/** Only encrypted response files or compact JWE. Never reads plaintext snapshots or credentials. */
export function encryptedBundleText(text:string):string{
  if(Buffer.byteLength(text)>limits.bundle)throw new EdgeAccountError('EDGE_ENVELOPE_TOO_LARGE',413);
  const trimmed=text.trim();
  if(!trimmed.startsWith('{'))return trimmed;
  try{return parsed(responseSchema,JSON.parse(trimmed),'EDGE_RESPONSE_INVALID').bundle;}catch(e){if(e instanceof EdgeAccountError)throw e;throw new EdgeAccountError('EDGE_RESPONSE_INVALID');}
}
export async function readEncryptedBundleFile(path:string):Promise<string>{
  if((await stat(path)).size>limits.bundle)throw new EdgeAccountError('EDGE_ENVELOPE_TOO_LARGE',413);
  return encryptedBundleText(await readFile(path,'utf8'));
}
