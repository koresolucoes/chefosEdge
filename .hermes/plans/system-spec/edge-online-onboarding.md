# Edge ↔ conta online de testes — contrato MVP v1

## Autorização e estado verificado

O usuário autorizou implementar o vínculo Edge com `teste / Matriz`, incluindo mudanças em Core/Portal, SOMENTE em branches e testes isolados, sem deploy em produção. Identificador observado da unidade: `2e000629-2908-4934-882b-7914a67a6645`. Gestão: `https://gestao.chefos.online`; Core: `https://core.chefos.online`; Auth: `https://auth.chefos.online`. Login online e leitura dos cadastros foram executados: 4 ativos (1 equipe fixa + 3 extras), 0 ativos sem PIN. Nenhum cadastro online foi alterado. Esses fatos NÃO significam que a unidade foi vinculada ou importada.

O piloto local atual é sintético e está parado. Seus dados e pareamentos serão preservados. A instalação vinculada usará outro diretório/banco local, sem substituir silenciosamente a unidade do dispositivo já ativado. Um novo pareamento legítimo será necessário para entrar na unidade vinculada; não copiar cookies/tokens de dispositivos ou sessões da nuvem.

## Fontes e isolamento

- Edge: `C:/Users/Kores/chefosEdge`, branch local `pilot/edge-primary` (sem commit inicial até os gates finais).
- Core de operação local: baseline privado readonly `.runtime/core`, SHA `7c580613fb3bdd0b486d2665d73e02ed4506a549`.
- Core feature: `.runtime/onboarding/core`, branch `feat/edge-test-onboarding` a partir desse SHA.
- Portal feature: `.runtime/onboarding/portal`, branch `feat/edge-test-onboarding`, base `55bd7ba8f821e737388cfd85df15d627c0809129`.
- Os novos Core/Portal privados continuam ignorados e NÃO serão publicados no remoto Edge público. Nenhum agente faz commit, push, instalação ou deploy.
- Fixtures: somente PostgreSQL 17 nativo, host loopback, bancos `chefos_edge_test_*`, diretórios exclusivos. Sem DATABASE_URL produtiva, SQL cloud, Supabase de produção ou API de mutação online. Dados de testes gerados e explicitamente fictícios; jamais simular que sejam PINs/dados extraídos da conta real.

## Escopo funcional mínimo

Vinculação inicial segura; importar unidade, identidade de proprietário, cargos, permissões/negações e funcionários ativos com material de verificação dos PINs existentes; operar identificação e ponto através do Core local real sem nuvem após o bootstrap. NÃO reseta PINs, cadastra clock-ins automaticamente, copia sessões/credenciais WEB/NATIVE cloud, sincroniza vendas ou implementa sync bidirecional, fiscal, Linux/LAN/24h ou ponto legal. Pessoas privadas (CPF/endereço/salário/contatos/banco), fotos e histórico de ponto não entram no snapshot.

## Contrato HTTP e criptografia

Core feature, opcional e DESABILITADO por padrão:

`POST /v1/stores/:storeId/edge/bootstrap`

Corpo estrito `{ request: EdgeBootstrapRequest }`. Autenticação humana oficial existente + conta proprietária da unidade + autorização existente de provisionar dispositivos e consultar equipe. Configuração do serviço também contém allowlist explícita de unidades de teste; sem configuração não há exportação. Isso impede habilitação automática para outros restaurantes.

`EdgeBootstrapRequest`:

```text
version: 1
edge_id: UUID
request_id: UUID
nonce: base64url canônico de 32 bytes
created_at: RFC3339 UTC
expires_at: RFC3339 UTC, no máximo 10 minutos depois de created_at
encryption_jwk: RSA público 3072 bits ou mais, expoente seguro; sem parâmetros privados
```

Resposta estrita `{ version: 1, bundle: <JWE compacto>, summary: { store_id, store_name, employee_count, role_count, offline_until } }`. Não retornar hash de PIN, PIN plaintext, chave privada, token humano ou snapshot aberto. `cache-control: no-store`.

Envelope: snapshot assinado Ed25519/JWS com header protegido ESTRITO `{alg:'EdDSA',kid:<configuração>,typ:'JWT'}`, depois cifrado para a chave RSA do Edge com header JWE ESTRITO `{alg:'RSA-OAEP-256',enc:'A256GCM',cty:'JWT'}`; rejeitar campos extras e tipos ausentes/incorretos. A chave de assinatura NÃO vem do pedido. Edge verifica contra chave pública de emissor confiável configurada por canal seguro; não aceita JWK/URL de emissor fornecidos pelo bundle. Sem redirects, HTTP inseguro ou TLS global desabilitado ao buscar configuração cloud. Para fixtures locais, o teste injeta explicitamente chave pública e emissor próprios; essa injeção não é modo inseguro de produção. Decisão interoperável preserva o emissor Core existente: RED HTTPS Core→Edge documentou rejeição de `typ:JWT`, seguido de GREEN com header estrito completo; não remover `typ` do emissor.

Claims JWS ESTRITOS e obrigatórios: `iss`=origem Core configurada, `aud`=`chefos-edge-bootstrap`, `sub`=UUID da conta Auth Core verificada, `jti`=request_id, `iat`, `nbf`, `exp`=offline_until, `snapshot`; nenhum claim extra. Exigir `sub = snapshot.owner.id = snapshot.store.owner_account_id` antes de qualquer efeito, além do escopo da unidade confiável. RED Core→Edge confirmou `sub` antes não admitido; RED de importação PostgreSQL confirmou a ausência do guard semântico de UUID divergente; GREEN exige presença/formato/igualdade, sem afrouxar strict nem retirar `sub` do Core. Payload estrito `snapshot`:

```text
version: 1
edge_id, request_id, nonce
issued_at, import_until, offline_until
owner: { id, email, display_name, email_verified }
store: { id, owner_account_id, name, company_name, timezone }
roles: [{ id, store_id, name, permissions, denied_permissions, revision }]
employees: [{ id, person_id, store_id, role_id, name, matricula,
  status:'ACTIVE', salary_type, employment_kind, hire_date,
  termination_date, revision, pin:{ hash, version } }]
```

Hash de PIN usa o formato Core existente `scrypt:<32 hex>:<128 hex>`. Hashes são secrets, mesmo sem PIN plaintext: só no snapshot cifrado e no estado local protegido. Exportar apenas empregados ACTIVE com cargo não arquivado e PIN configurado; informar quantidade excluída se houver diferença relevante, sem preencher material ausente. Preservar IDs, salt/hash e versão, sem re-hash de hash. Máximo 1000 cargos e 1000 funcionários; corpo HTTP Core máximo 8 KiB, snapshot JSON UTF-8 máximo 2 MiB e JWE compacto máximo 3 MiB em Core/Edge. JWT assinado decifrado não é snapshot: inclui claims/header/assinatura e expansão base64url, com teto defensivo Edge de 3 MiB. Os tetos de snapshot/envelope são simultâneos: o overhead pode impedir exportar um snapshot perto de 2 MiB. RED com export Core real acima de 2.500.000 bytes e JWT acima de 1.500.000 bytes precedeu alinhamento Edge, e RED independente precedeu guard UTF-8 de snapshot; não truncar entradas nem confundir bytes com caracteres. Não confiar em status/cargo/permissões fornecidos no pedido; derivar do banco sob autoridade real.

`issued_at`/`import_until` respeitam a validade da solicitação; importação inicial deve acontecer em até 10 minutos. `offline_until` é política de servidor, MVP máximo 8 horas, nunca escolhido livremente pelo cliente. Expiração após bootstrap interrompe comandos operacionais antes de efeitos até renovação legítima. Não prometer revogação instantânea enquanto desconectado: ela fica limitada pela validade do grant.

## Autoridade e persistência

Core: nova migration, nunca editar migrations históricas. Exportador SECURITY DEFINER com owner NOLOGIN, search_path fixo, verificações de proprietário/permissões/allowlist; nenhum GRANT SELECT de tabelas privadas de PIN para runtime. Reutilizar `withActor`/Auth/Database oficiais. Cadastro/recibo durável Edge por unidade+edge_id+thumbprint da chave e request_id, com dedupe/conflict/tenant isolation; registrar somente metadados/ciphertext, não snapshot plaintext. Não mudar privilégios runtime para facilitar fixture.

Edge: chaves e pending request em arquivos privados com ACL do usuário Windows, escrita atômica e sync. Estado instalado em diretório/banco NOVO explicitamente reservado; preparar as 46 migrations do Core local, autoridade bootstrap separada de runtime. Validar conexão local e cluster físico antes de importar. Importar o snapshot em uma transação: unidade/conta/cargos/funcionários/verificadores PIN + recibo de vínculo durável. Recusar banco com unidade preexistente desconhecida, outro issuer/store/edge/nonce/key, referências inconsistentes, envelope adulterado ou vencido, replay e rollback de revisão. No erro, rollback sem deixar vínculo parcial. Nunca resetar a fixture sintética atual.

Não criar sessão de gestão humana falsa. A identidade do proprietário e a capacidade limitada do bootstrap derivam da assinatura cloud verificada; permitem somente materialização e pareamento inicial local por comandos oficiais enquanto o grant é válido. Gestão humana local permanece fail-closed fora desse fluxo.

Core local operacional reutiliza autorização dispositivo/PIN e domínios oficiais. Sem seed sintético e sem CLOCK_IN automático no modo vinculado. Preservar proteção de ativação e isolamento por unidade. Registrar/retomar apenas estado Edge-owned; não copiar credenciais cloud para navegador/daemon. Uso offline precisa de guard de grant antes de login/ponto/outros comandos; não depender de Map/cache em memória para recibos/replay.

## UX MVP

Portal cloud feature: página de vínculo em Configurações, identifica claramente empresa/unidade, permite carregar solicitação pública do Edge, solicita confirmação e gera/download do bundle cifrado pelo endpoint oficial com sessão Auth existente. Não pede que o usuário copie senha/PIN para arquivos/chat. Erro explícito quando o endpoint não existe/não está habilitado no ambiente.

Edge: assistente local de configuração identifica modo não vinculado, gera solicitação pública, orienta autenticação na Gestão e permite importar o bundle cifrado. Exibe unidade/equipe e validade após confirmação; fornece o pareamento local legítimo, sem exibir secrets em logs. MVP por arquivo público de solicitação + arquivo cifrado de resposta evita CORS/PNA inseguro e não pode ser apresentado como auto-sync. HTTP de mutação apenas loopback com Host/Origin/CSRF específicos; sem callback aberto, open redirect, iframe remoto ou envio de dados secretos para origem arbitrária.

## Aceitação e evidência

TDD RED→GREEN em cada dono de arquivos; PostgreSQL real para ACLs/transactions/PIN e processos/HTTPS/browser reais quando alegados. Positivos: bootstrap proprietário, import atômico, mesmos IDs/hash/PIN válido, diretório funcional, identificação + ponto local com rede cloud bloqueada, restart sem reimport/duplicação. Negativos: usuário sem autorização, outra unidade/allowlist, nonce/key/issuer/aud/assinatura inválidos, expiração, replay concorrente, dados extras/referências inválidas, banco já ocupado, RLS/runtime sem leitura de PINs, host/origin/CSRF errados e nenhum efeito nas rejeições.

Diferenciar provas: conta online real apenas login/leitura; endpoint novo em branch com fixtures isoladas; import dos 4 funcionários reais ainda exige disponibilizar o endpoint num ambiente de testes aprovado. SEM DEPLOY EM PRODUÇÃO nesta autorização. Não anunciar vínculo real concluído enquanto esse último gate não for executado.
