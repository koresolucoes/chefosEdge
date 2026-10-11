# Bootstrap de conta Edge — MVP isolado

Este fluxo usa solicitação pública + bundle cifrado e mantém o Core local como autoridade operacional. Não é sincronização automática/bidirecional. O novo endpoint precisa existir e estar habilitado em um **ambiente de testes aprovado**; login na Gestão não importa funcionários por si só.

## Limites desta entrega

- Core/Portal de vínculo permanecem em worktrees privados, sem deploy em produção.
- Execução opt-in pelo código-fonte ou CLI compilada; o instalador anterior ainda não inclui o fluxo final.
- Só diretório NOVO `<raiz-do-Edge>/.data/edge-account-*` e banco reservado `chefos_edge_test_account*`.
- Não reutiliza a instalação sintética existente, não reseta PIN, não copia sessões cloud e não registra entrada de ponto automaticamente.
- TLS de desenvolvimento e bind loopback. Não há homologação LAN/Linux/24h ou serviço de boot.
- Grant offline temporário definido pelo emissor, limitado a oito horas. Renovação não é revogação instantânea offline nem atualização oculta de equipe.
- A observação temporal durável exige o **pool runtime gerenciado pelo Edge**, que confirma watermark/trava de expiração em uma transação independente e restrita. Triggers de SQL participam do rollback do comando: clientes SQL avulsos que contornem esse pool **não têm a mesma garantia** após abortar. `sql-only-limit.json` registra essa contraprova; não se declara homologação SQL-only.
- A validade efetiva do JWT usa `exp` em segundos arredondado para baixo, nunca uma tolerância que amplie o prazo. Importação verifica janela de importação e grant após locks e antes de confirmar; comandos gerenciados verificam também a fronteira de COMMIT.

## Configuração de confiança

Obtenha por canal seguro uma configuração JSON pública com `issuer` (origem HTTPS Core), `kid`, `signingPublicJwk` (Ed25519 público) e `storeId` autorizado. Nunca use chave privada, `.env`, senha, token ou conteúdo fornecido pelo próprio bundle como âncora de confiança. O serviço recusa adotar diretório/banco existentes não reservados.

## Entrada única e supervisão

Na raiz do projeto, com Node 24 e componentes privados preparados:

```bash
.runtime/node/node.exe --import tsx scripts/edge-account.ts serve \
  --data-dir .data/edge-account-NOVO \
  --trust CAMINHO_CONFIGURACAO_PUBLICA_CONFIAVEL.json \
  --database chefos_edge_test_account \
  --db-port 55492 --base-port 4790
```

O servidor informa `setupUrl` no evento `ready`; abra o assistente `/edge/setup` nessa origem. A quinta porta é do assistente, além de Core/Auth/Gestão/Operação.

O supervisor desktop pode acrescentar `--desktop` e enviar uma linha `stop` ou fechar stdin. Ambos são observados antes do bootstrap; o mesmo lifecycle trata sinais e pipes interrompidos. Sem supervisão desktop, use Ctrl+C para parada graciosa. Os dados são preservados.

A entrada principal equivalente é:

```bash
.runtime/node/node.exe --import tsx src/server.ts \
  --account-trust=CAMINHO_CONFIGURACAO_PUBLICA_CONFIAVEL.json \
  --data-dir=.data/edge-account-NOVO \
  --database=chefos_edge_test_account --db-port=55492 --port-base=4790
```

Após compilar com o TypeScript do projeto, as entradas correspondentes são `dist/scripts/edge-account.js` e `dist/src/server.js`; mantenha `--import tsx` porque o Core privado fixado é consumido por sua fonte TypeScript.

## Jornada por arquivos

1. No assistente Edge, baixar solicitação **pública**. A chave privada fica local.
2. Na Gestão feature, selecionar e confirmar empresa/unidade em Configurações → Edge e carregar a solicitação.
3. Autorizar explicitamente; o Core deve autenticar o proprietário, verificar permissões e allowlists e devolver apenas o bundle JWE cifrado.
4. Importar o arquivo `.jwe` no Edge. A validação integral precede a materialização transacional e o recibo durável.
5. Gerar e consumir o pareamento local legítimo no Portal operacional; identificar funcionário pelo PIN existente e registrar ponto manualmente.

Endpoint ausente/desabilitado é um bloqueio explícito, não motivo para gerar funcionários/PINs fictícios ou contornar a ativação.

## Evidência e publicação

Logs/fixtures privados ficam em `test-results/account-onboarding/`, ignorados no Git. Testes individuais, integração Core→Edge→Portal, revisão independente e vínculo real são gates separados; aprovação de um não substitui os demais. Nenhum arquivo privado, chave, dados de funcionário, bundle Core/Portal ou instalador completo pertence ao remoto público Edge.
