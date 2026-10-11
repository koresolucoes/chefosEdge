import {readFile,open} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {EdgeAccountError,parsed,trustSchema} from '../src/cloud/contracts.js';
import {openAccountDatabase,importAccountBundle,readAccountStatus} from '../src/cloud/database.js';
import {readEncryptedBundleFile} from '../src/cloud/bundle-file.js';
import {runPilotCli} from '../src/server.js';

const help=`ChefOS Edge — bootstrap de conta isolado, por arquivos; nenhum deploy/conexão cloud automática.
Uso: node --import tsx scripts/edge-account.ts <request|import|status|serve> --data-dir <.data/edge-account-NOVO> --trust <configuração-pública-confiável.json>
request [--out <solicitação-pública.json>]
import --bundle <resposta-cifrada.json|bundle.jwe> [--db-port 55492] [--database chefos_edge_test_account]
status [--db-port 55492] [--database chefos_edge_test_account]
serve [--db-port 55492] [--database chefos_edge_test_account] [--base-port 4790]
serve --desktop observa stop/EOF antes do bootstrap e encerra sem perder os dados.
Trust: {issuer: origem HTTPS Core, kid: id Ed25519, signingPublicJwk: chave PÚBLICA confiável, storeId: UUID autorizado}.
A configuração é fornecida por canal seguro, NUNCA pelo bundle. Não use .env/vault/credenciais cloud.
O endpoint cloud novo ainda precisa estar habilitado em um ambiente de testes aprovado.
`;
export async function runEdgeAccount(argv:string[]):Promise<void>{
  const args=parseArgs({args:argv,allowPositionals:true,strict:true,options:{help:{type:'boolean'},desktop:{type:'boolean'},'data-dir':{type:'string'},trust:{type:'string'},out:{type:'string'},bundle:{type:'string'},'db-port':{type:'string'},database:{type:'string'},'base-port':{type:'string'}}});
  if(args.values.help){process.stdout.write(help);return;}
  if(process.versions.node.split('.')[0]!=='24')throw new EdgeAccountError('EDGE_NODE_24_REQUIRED');
  const command=args.positionals[0];
  if(args.positionals.length!==1||!['request','import','status','serve'].includes(command??'')||!args.values['data-dir']||!args.values.trust)throw new EdgeAccountError('EDGE_CLI_ARGUMENTS_REQUIRED');
  if(args.values.desktop&&command!=='serve')throw new EdgeAccountError('EDGE_CLI_ARGUMENTS_REQUIRED');
  const trustPath=resolve(args.values.trust);
  if(/(?:^|[\\/])\.env(?:\.|$)/i.test(trustPath))throw new EdgeAccountError('EDGE_TRUST_FILE_REQUIRED');
  let raw:unknown;try{raw=JSON.parse(await readFile(trustPath,'utf8'));}catch{throw new EdgeAccountError('EDGE_TRUST_FILE_REQUIRED');}
  const trust=parsed(trustSchema,raw,'EDGE_TRUST_INVALID');
  const dataDir=resolve(args.values['data-dir']),dbPort=Number(args.values['db-port']??55492),databaseName=args.values.database??'chefos_edge_test_account';
  if(command==='serve'){
    const base=Number(args.values['base-port']??4790);
    // Main lifecycle is the only supervisor: early EOF/signals and EPIPE are retained through bootstrap.
    await runPilotCli([...(args.values.desktop?['--desktop']:[]),'--account-trust='+trustPath,
      '--data-dir='+dataDir,'--db-port='+dbPort,'--database='+databaseName,'--port-base='+base]);return;
  }
  const account=await reserveAccountDirectory({dataDir,trust});
  if(command==='request'){
    const request=await account.createRequest(),path=resolve(args.values.out??join(dataDir,'chefos-edge-request-'+request.request_id+'.json'));
    const file=await open(path,'wx',0o600).catch(()=>{throw new EdgeAccountError('EDGE_PUBLIC_REQUEST_DESTINATION_OCCUPIED');});
    try{await file.writeFile(JSON.stringify(request,null,2)+'\n');await file.sync();}finally{await file.close();}
    process.stdout.write(JSON.stringify({mode:'request_created',request_file:path,expires_at:request.expires_at})+'\n');return;
  }
  const database=await openAccountDatabase({account,port:dbPort,databaseName});
  try{
    if(command==='import'){
      if(!args.values.bundle)throw new EdgeAccountError('EDGE_CLI_BUNDLE_REQUIRED');
      const status=await importAccountBundle(database,account,await readEncryptedBundleFile(resolve(args.values.bundle)));process.stdout.write(JSON.stringify(status)+'\n');
    }else process.stdout.write(JSON.stringify(await readAccountStatus(database,account))+'\n');
  }finally{await database.stop();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  runEdgeAccount(process.argv.slice(2)).catch(e=>{const code=e instanceof EdgeAccountError?e.code:'EDGE_CLI_FAILED';process.stderr.write(code+'\n');process.exitCode=1;});
}
