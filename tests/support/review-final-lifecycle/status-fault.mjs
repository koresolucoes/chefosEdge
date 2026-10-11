import {mock} from 'node:test';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {arm} from './retry-fault.mjs';
const url=pathToFileURL(resolve(process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/cloud/server.js':'src/cloud/server.ts')).href;
const real=await import(url);
mock.module(url,{namedExports:{...real,startAccountServer:async(options)=>{
  const pilot=await real.startAccountServer(options);
  arm();
  return {...pilot,status:async()=>{throw new Error('EDGE_STATUS_TEST_FAILURE');}};
}}});
