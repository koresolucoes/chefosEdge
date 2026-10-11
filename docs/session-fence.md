# Fence durável de sessão para CREATE de pedido

## Contrato e integração

Implementação Edge em `src/runtime/session-fence.ts`, sem alterações no Core ou Portal:

```ts
export interface OrderCommandFenceInput {
  storeId: string;
  employeeId: string;
  sessionId: string;
  deviceHash: string;
  requestKey: string;
  body: unknown;
}
export function installSessionFence(adminPool: pg.Pool): Promise<void>;
export function fenceOrderCommand(runtimePool: pg.Pool, input: OrderCommandFenceInput): Promise<void>;
export class EdgeCommandFenceError extends Error; // code e statusCode públicos
```

O instalador precisa de autoridade administrativa separada para criar a role e objetos **Edge-owned**. Executá-lo antes de admitir comandos, não com o pool runtime. Ele é transacional, serializado por advisory lock e pode ser reaplicado sem apagar claims.

O chamador deve aplicar a fence **somente a `POST /v1/stores/:storeId/orders` (CREATE), para ator `OPERATOR` e `Idempotency-Key` UUID**. Resolver o ator com o `businessActor` do Core, que usa `operatorCredential` e `AccessRepository.resolve`, antes de chamar a fence. Nunca aceitar employee/session/device fornecidos pelo cliente como identidade. O transporte NATIVE HTTP requer os três headers `x-device-id`, `x-device-token` e `x-operator-token`; WEB usa as credenciais/cookies oficiais e Origin operacional.

```ts
await installSessionFence(adminPool); // no bootstrap administrativo

// No hook do CREATE, depois da autenticação Core e antes de executar o comando:
await fenceOrderCommand(runtimePool, {
  storeId: actor.storeId,
  employeeId: actor.employeeId,
  sessionId: actor.sessionId,
  deviceHash: actor.deviceHash,
  requestKey: idempotencyKey,
  body: request.body,
});
// Apenas após a resolução bem-sucedida da Promise, delegar ao Core original.
```

Manter body, chave e identidade inalterados entre claim e delegação. Não usar `Promise.all` entre fence e Core, nem compartilhar uma transação externa: a fence abre sua própria transação pelo pool e precisa confirmar **antes** do comando Core. Autorização de domínio continua pertencendo ao Core. A fence não confirma que uma venda existe, não valida regras comerciais e não resolve credenciais por conta própria.

## Persistência, concorrência e privilégios

`edge_command_private.order_fence` guarda somente:

- `store_id`, `request_key` (chave primária composta);
- `employee_id`, `session_id` originais;
- `device_hash`, `body_hash` SHA-256 hexadecimal;
- `claimed_at` (primeiro claim, nunca renovado por retry).

Não há tokens, cookies, PIN, body integral, resposta, ID do pedido ou cópia de recibos Core. Metadados e hashes ainda são sensíveis: manter o banco e backups privados.

A rotina estreita `edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text)` é `SECURITY DEFINER`, com `search_path=pg_catalog` e referências de relações totalmente qualificadas. Sua dona é `chefos_edge_fence_owner`: `NOLOGIN`, sem superuser, criação de banco/role, replicação, `BYPASSRLS` ou memberships. Nenhuma autoridade Core é concedida à dona da fence; não há leitura de tabelas Core nem mudança de ACL/RLS Core pelo instalador ou claim. Role ou ownership preexistentes inseguros bloqueiam a instalação, em vez de serem adotados silenciosamente.

O login `chefos_edge_runtime` recebe somente `USAGE` no schema privado e `EXECUTE` nessa função. Não recebe SELECT, INSERT, UPDATE, DELETE, TRUNCATE, CREATE ou ownership dos objetos da fence. `PUBLIC` não recebe execução. Reinstalar remove inclusive um grant CREATE indevido do runtime no namespace. Não existe função de reset/deleção nem TTL automático.

O claim usa `INSERT ... ON CONFLICT (store_id,request_key) DO NOTHING` e depois lê o registro original, sem UPDATE no retry. A transação é explicitamente `READ COMMITTED`: o INSERT concorrente aguarda o vencedor, e o SELECT seguinte vê seu registro confirmado. A Promise só resolve depois de `COMMIT`, com `SET LOCAL synchronous_commit='on'`; o ajuste não vaza para o pool. A durabilidade depende também de PostgreSQL/storage configurados corretamente (`fsync=on` na fixture) e de preservar/restaurar o banco Edge junto ao Core.

O runtime é autoridade de serviço confiável, não uma API SQL para clientes: a função não autentica os UUIDs recebidos. Não conceder suas credenciais a usuários ou outras aplicações.

## Fingerprint e erros

O body é serializado canonicamente em memória: chaves de objetos ordenadas recursivamente, arrays na ordem original e primitivas com a representação JSON ECMAScript; SHA-256 é calculado sobre UTF-8. A ordem das propriedades não gera conflito. Alteração de array, valor, campo omitido versus presente ou texto gera outro fingerprint. Não são aplicados defaults/trim comerciais nem normalização Unicode; esta é uma comparação conservadora do JSON, não um fork do domínio Core ou promessa de conformidade com outro padrão de canonicalização.

Valores não JSON (undefined, números não finitos, BigInt, função, objeto exótico, ciclo, sparse array, símbolo ou accessor) e identificadores malformados são recusados, não corrigidos. UUIDs seguem `z.uuid()` do stack existente; deviceHash deve ser SHA-256 hexadecimal minúsculo.

| Situação | Resultado |
|---|---|
| Primeiro `(storeId, requestKey)` | Claim durável; Core pode receber o CREATE |
| Mesma identidade, sessão, device e fingerprint | Permitido; **Core** mantém sua idempotência e seus recibos |
| Outra sessão, empregado ou device | HTTP 409 `EDGE_COMMAND_SESSION_CHANGED`, antes de delegar |
| Mesma identidade com outro body | HTTP 409 `EDGE_COMMAND_PAYLOAD_CHANGED`, antes de delegar |
| Input não JSON ou identificadores inválidos | HTTP 400 `EDGE_COMMAND_INVALID`, sem claim |
| Falha de conexão, ACL, consulta/commit ou retorno desconhecido da rotina | HTTP 503 `EDGE_COMMAND_FENCE_UNAVAILABLE`, sem delegação |

Conflito de identidade tem prioridade sobre conflito de body. Erros operacionais da fence são sanitizados: não publicar detalhes PostgreSQL. O instalador administrativo pode falhar com `EDGE_FENCE_OWNER_UNSAFE`, `EDGE_FENCE_SCHEMA_UNSAFE` ou `EDGE_FENCE_OBJECT_UNSAFE`; isso bloqueia bootstrap, não autoriza continuar sem fence.

## Limite deliberado: fail-closed, não exactly-once

Os recibos CREATE do Core são por sessão. Sem fence, o mesmo UUID depois de um re-login pode criar outra venda. A fence fixa a identidade original **antes** do Core, mas essas são duas transações distintas:

1. O claim pode confirmar e o processo cair antes do Core. A chave permanece reservada, mesmo sem venda.
2. O Core pode confirmar a venda e a resposta se perder. A chave continua vinculada à sessão original.
3. O Core pode rejeitar o comando depois do claim. A fence também não libera a chave automaticamente.

Na mesma sessão, o retry idêntico continua sendo delegado ao mecanismo idempotente Core. **Depois de re-login, erro ou resposta perdida exigem reconciliação visual do pedido na listagem autorizada. Não gerar chave nova para tentar a mesma venda; isso contornaria a proteção e poderia duplicar a venda.** A confirmação Core por chave sob a nova sessão, se negativa, não demonstra que o comando antigo não confirmou ou não está em execução.

Não há cache/replay de respostas Edge, consulta privilegiada aos recibos de outra sessão, recuperação automática entre sessões, extensão de sessão, reset runtime ou garantia exactly-once global. Um novo UUID só deve representar uma nova intenção, após reconciliação humana da anterior. Apagar/restaurar isoladamente os claims, admitir CREATE por um caminho que não passa pelo hook ou perder o estado antes do Core invalida a proteção.

## Evidência TDD e execução

Fixture real: PostgreSQL 17.10 do pacote já instalado; loopback `127.0.0.1:55435`, banco `chefos_edge_test_fence`, diretório descartável exclusivo `.data/test-separate/session-fence-*`. Usa `openPilotDatabase`, migra o Core fixado sem alterá-lo, autentica o runtime real e encerra o processo PostgreSQL que ela própria abriu. Credenciais privadas são lidas somente em memória, nunca impressas. Não usa DATABASE_URL de ambiente, produção ou serviços cloud.

Cada filtro abaixo foi executado em RED antes da respectiva implementação. Comando exato usado para cada linha:

```bash
node --import tsx --test --test-name-pattern='<filtro>' tests/session-fence.test.ts
```

| Filtro executado | RED observado |
|---|---|
| `first claim` | `session-fence implementation is required` (RED estrutural) |
| `same session retry` | `23505`, duplicate key, em vez de aceitar retry |
| `real Core re-login` | Missing expected rejection; CREATE real sob nova sessão não era bloqueado |
| `employee change` | Missing expected rejection |
| `device change` | Missing expected rejection |
| `payload change` | Missing expected rejection |
| `canonical JSON` | `EDGE_COMMAND_PAYLOAD_CHANGED` para apenas reordenação de propriedades |
| `non-JSON payloads` | `ERR_INVALID_ARG_TYPE`, em vez de 400 `EDGE_COMMAND_INVALID` |
| `malformed identity` | `22P02`, em vez de 400 `EDGE_COMMAND_INVALID` |
| `forces synchronous commit` | `23514`, claim is not synchronous, com runtime configurado `off` |
| `database denial` | `42501`, em vez de erro 503 sanitizado |
| `unknown database claim` | Missing expected rejection para retorno SQL NULL |
| `unsafe SECURITY DEFINER` | Missing expected rejection para owner inseguro |
| `removes runtime CREATE` | `true !== false` para CREATE que sobreviveu ao reinstall |
| `foreign-owned Edge objects` | Missing expected rejection para ownership externo |

Depois de cada implementação foi executado GREEN com o arquivo da fence; a execução final cobre **24 testes passando, nenhum failure/skip**, incluindo caracterizações adicionais de concorrência, bloqueio de transação real, ACLs negadas, search_path hostil, restart nativo e reinstall concorrente. O teste Core reutiliza `businessActor`, login PIN local, `AccessRepository` e `OrderRepository` reais: retry da sessão original retorna o mesmo pedido; re-login é recusado antes de uma nova chamada de CREATE, e continua havendo exatamente um pedido e um recibo CREATE para a chave.

```bash
# Node oficial portátil utilizado no GREEN final; export executado na sessão:
export PATH='/c/Users/Kores/AppData/Local/hermes/profiles/chefos/cache/audits/chefosCore-report-20261008/tools/node-v24.21.0-win-x64':"$PATH"
node --version # v24.21.0
node --import tsx --test tests/session-fence.test.ts

# Typecheck restrito aos arquivos entregues e suas dependências:
node node_modules/typescript/bin/tsc --noEmit --target ES2023 --module NodeNext --moduleResolution NodeNext --strict --esModuleInterop --skipLibCheck --types node src/runtime/session-fence.ts tests/session-fence.test.ts
```

Os primeiros ciclos foram executados com o Node global 26.7.0 detectado; o GREEN completo final usa Node 24.21.0 requerido pelo projeto. Os testes não dependem da composição HTTP/browser em construção paralela: a integração do hook no servidor e o E2E WEB são responsabilidade da composição parent. Testes adicionais de restart/ACL/concorrência caracterizam o comportamento já implementado, não representam novos ciclos RED artificiais. A evidência desta entrega é de PostgreSQL e repos/atores Core reais no Windows, não de E2E navegador, outros sistemas operacionais, crash físico de storage ou garantia exactly-once.
