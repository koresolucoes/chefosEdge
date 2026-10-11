# ChefOS Edge · Estado atual e limites

**Estado:** diagnóstico somente leitura, realizado em 2026-10-10. Nenhuma implementação nova nesta etapa.

## Resumo executivo

Existe um **piloto local operacional**, reutilizando Core e Portal oficiais, não um servidor principal homologado para uso real. PDV, KDS, caixa e ponto têm jornadas executadas em fixtures locais; isso não equivale à unidade real vinculada nem a uma instalação liberada.

A última suíte está completa e reprovada: 67/67 arquivos, 380 testes registrados, 373 pass, 6 fail, 1 cancelled e 0 skipped. Typecheck/build passaram. O suplemento do CLI account compilado passou 5/5, incluindo um caso apenas lógico; não somar suas execuções sobrepostas aos totais únicos. Ambas revisões independentes reprovaram.

A auditoria dos artefatos foi repetida em modo somente leitura nesta etapa: inventário, TAP, hashes dos logs e 150 fontes monitoradas continuam consistentes, sem drift; Portal aprovado também preservado. Não foram repetidos os testes nativos.

Às 06:20:13, UTC-03, uma sondagem TCP somente leitura não encontrou listeners nas portas conhecidas 4310–4313, 4680–4683 e 4790–4794. **O Edge não responde nessas configurações conhecidas agora.** Não concluir que toda possível instalação em porta diferente está parada; não se abriu, fechou ou reiniciou GUI/serviço.

## Matriz de capacidade

| Área | O que existe | O que não está aprovado/entregue |
|---|---|---|
| Operação local | Core real, PostgreSQL local, Portal/assets locais, comandos e sessões operacionais | Homologação da unidade real, restauração integral, operação contínua 24h |
| Conta online | Bootstrap assinado/cifrado, importação e renovação limitadas em branches/fixtures | Vínculo/importação efetiva de teste/Matriz; atualização geral de equipe |
| Realtime local | SSE, eventos persistidos, PostgreSQL LISTEN/NOTIFY e reconciliação no código Core/Portal | Homologação multi-terminal LAN/Android e painel unificado de saúde |
| Reconexão | Feed do Portal tem backoff, fallback e reconciliação | Ferramentas de diagnóstico/reconexão por alvo na Central Edge |
| Sincronização cloud | Não há conector geral Edge↔cloud no src/scripts inspecionados | Envio/recepção duráveis, execução manual, verificação e conflitos |
| Rede local | HTTPS e filtros; servidores limitados a loopback | Acesso seguro de outros equipamentos, descoberta, TLS LAN confiável |
| Android | Core tem contratos de dispositivo/operador reutilizáveis | App adaptado, pareamento local, roteamento por autoridade e testes físicos |
| Interface | Launcher nativo, Portal operacional e assistente HTML | Central Edge consistente com os tokens do Portal |
| Backup/distribuição | Backup do journal de ponto e instalador piloto privado anteriores | Backup/restore integral, serviço Windows no boot, EXE final aprovado |

## Bloqueadores que continuam abertos

- `edge-account-pending.test.ts`: não confirmou espera pelo advisory lock. Isso não prova por si só um bug de nonce; causa ainda não isolada.
- `pilot-seed.test.ts`: timeout/cancelamento do fluxo operacional e erro de provisionamento PostgreSQL.
- `cli.test.ts`: deadline de parada durante bootstrap e porta ocupada; stop memoizado do modo sintético também segue declarado.
- `CE-SEC-POR-001/002`: retenção temporal insuficiente nos modelos de observer outage/rollback. Prova de código/modelo, ainda sem nova reprodução PG/HTTP.
- `BROWSER-CLEANUP-001/ERROR-002`: falhas de cleanup e preservação da exceção no harness browser, reproduzidas apenas logicamente.

O modo vinculado atual tem grant assinado de no máximo 8 horas e gestão humana local desabilitada. Renovação do MVP exige equipe inalterada; trocar pessoas/permissões precisa de reconciliação nova. Não prolongar grant nem remover guards para prometer disponibilidade offline indefinida.

## Evidências verificáveis

Paths relativos à raiz `C:/Users/Kores/chefosEdge`:

- `test-results/account-onboarding/parent-post-round/resultado-final-bloqueado.md`, `final-gate-audit.json`, `gates/summary.json` e `audit-final-gates.py`.
- `src/runtime/ingress.ts:19-39`, `src/portal/server.ts:22-35,54`, `src/cloud/server.ts:28-58`: loopback e composição atual.
- `.runtime/core/src/modules/realtime/http/routes.ts:23-50`, `repository/realtime-repository.ts:11-24`, `repository/postgres-wakeups.ts:14-31`.
- `.runtime/onboarding/portal/src/core/realtime-client.ts:9-29`, `operation-change-feed.ts:10-40`.
- `src/cloud/database.ts:113-122`, `setup-page.ts:6-10`: bootstrap/renovação não são auto-sync.
- `.runtime/core/database/migrations/0011_catalog_channels_copy_schema.sql:27-47`: sync/inbox de integração merchant e outbox de metadados, não conector Edge completo.
- Capturas históricas de fixtures: `test-results/windows-launcher/launcher-ui.png`, `test-results/browser-flow/pdv-order-desktop.png`, `test-results/account-onboarding/fixes/final-authorized/browser/edge-green/setup-bound-fictional.png`. Não são telas live da conta real.

Core baseline: `7c580613fb3bdd0b486d2665d73e02ed4506a549`; manifesto monitorado: `f9ed1a05df09de8b11ba19b52dca1eee8ef8f3b3858e573dafb590d13844bdfc`.

Nenhum deploy, commit, push, cadastro cloud, instalação ou ação sobre o cluster histórico foi realizado nesta etapa.
