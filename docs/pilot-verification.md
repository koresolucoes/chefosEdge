# Verificação do piloto Edge

## Escopo e snapshots

Implementação local Windows de Edge principal, sem alteração de produção/push/deploy. Core e fontes do Portal permaneceram sem alteração rastreada.

- Core: `7c580613fb3bdd0b486d2665d73e02ed4506a549`.
- Portal: `55bd7ba8f821e737388cfd85df15d627c0809129`.
- Node executado: `24.21.0` (portátil).
- PostgreSQL executado: `17.10`, 46 migrations Core.
- Chromium/Playwright executados contra o piloto local; autenticação WEB real com cookies Secure/HttpOnly e confirmação de PIN.

## Gates finais executados

| Gate | Resultado |
|---|---|
| Suite Node serial completa após correções | **87 pass; 0 fail; 0 skipped; 0 cancelled** |
| TypeScript global | exit 0 |
| Build global | exit 0 |
| `npm audit --omit=dev` | 0 vulnerabilidades reportadas |
| CLI source | help, argumentos inválidos, stack real/smoke/backup/shutdown aprovados |
| Launcher `run-pilot.cmd --smoke` | stack persistente real, readiness/Portal e backup aprovados; encerrado |
| CLI compilada `dist/src/server.js --smoke` | stack real em fixture própria; aprovado; encerrado |
| Core/Portal source | `git status --short` sem alterações |
| Exclusões de Git | Core/Portal privados, Node, dados e relatório TAP ignorados |
| Cleanup | portas consultadas do piloto/fixtures fechadas após execução |
| Revisão independente | Segunda rodada **aprovada**, sem novos bloqueantes comprovados; os dois achados da primeira rodada foram corrigidos. Parecer estático em test-results/independent-review-2.json; suíte real executada pelo parent |

A contagem 87 vem do resumo do runner (`test-results/final-suite-after-review.tap`), incluindo subtests. O plano TAP top-level é 61; não confundir quantidade de arquivos/top-level com total de testes. Baseline anterior: 74/74.

Duração reportada do runner após correções: `228682.1503 ms`. A execução serial evita sobreposição de startups/shutdowns pesados de PostgreSQL no Windows.

## Jornada WEB exercitada

1. Portal abre com rede externa bloqueada; CSS oficial realmente aplicado (`Inter` via computedStyle).
2. WEB pareado; cookies Secure/HttpOnly/SameSite Strict verificados.
3. Identificação por empregado/PIN e jornada WORKING reconhecidas.
4. Caixa aberto com fundo de **1000 centavos**.
5. Uma venda de **1234 centavos** criada pelo PDV.
6. Retry na mesma sessão retorna o mesmo pedido.
7. KDS em outro perfil autenticado: iniciar, pronto e expedir; produção COMPLETED.
8. Dinheiro entregue de **1500 centavos**, troco de **266 centavos**, saldo zero.
9. Caixa fechado: esperado **2234 centavos**, variância zero.
10. Intervalo e retorno pelo ponto, com nova confirmação de PIN; durante intervalo o acesso ao PDV é negado.
11. Cozinha sem acesso ao caixa.
12. Re-login WEB real: chave original negada com **409 EDGE_COMMAND_SESSION_CHANGED**; consulta posterior confirma exatamente uma venda.
13. Journal integrado contém quatro eventos (duas entradas iniciais, intervalo, retorno); backup relido/verificado.
14. PDV, KDS, caixa e ponto exercitados em desktop e viewport mobile; ponto/PDV com assert de ausência de overflow horizontal.

Relatório do navegador: `test-results/browser-flow/report.json`: nenhuma origem externa tentada, nenhuma exceção JS, nenhuma resposta 5xx, nenhuma console error não esperada.

Esses resultados provam as etapas executadas; não são um teste de 24h nem um corte da rede local/energia.

## Novas fronteiras RED → GREEN

- HTTP re-login, antes do hook: **201 em vez de 409**, reproduzindo delegação indevida da mesma venda sob outra sessão. Após integrar o fence: 409, um pedido e um recibo CREATE persistidos.
- Rejeitados sem reservar chave: caller não autenticado e funcionário de cozinha sem autorização.
- Backup de ponto no servidor: export inexistente foi RED estrutural; após instalar journal antes do seed, dois CLOCK_IN capturados e backup relido/verificado. Jornada WEB posterior verifica quatro eventos reais.
- CLI source ausente foi RED estrutural; três testes do CLI passaram com stack real.
- Três TS7022 no teste browser foram reproduzidos; tipos Playwright explícitos corrigiram, e typecheck global passou.
- Durante validação do launcher, a invocação de `cmd.exe` via Python com caminho híbrido de barras falhou até para `ver`. Normalizar o executável com `Path` resolveu a invocação; não foi necessário alterar o launcher. O smoke real do `.cmd` passou.

### Correções da primeira revisão

- Packager usa lstat para rejeitar links/junctions nos inputs de dist, runtime e notices, incluindo ancestrais, filtro de cópia e staging antes de transformação/promoção. Dez casos reais de junction verificam rejeição e preservação do pacote anterior; arquivo Portal: 24/24 aprovados. Alguns RED recusavam apenas por EPERM da cópia, outros aceitavam a entrada; GREEN exige a rejeição explícita antes da promoção.
- Smoke trata error/aborted do IncomingMessage. TLS real com corpo truncado/socket destruído reproduziu Promise pendente após headers e desconexão; após correção, rejeição EDGE_SMOKE_ABORTED e finally com listener encerrado, sem interceptar uncaught exception; 2/2 aprovados.
- Parent reempacotou o Portal, reexecutou toda a suíte (87/87), typecheck/build, launcher persistente e CLI compilada reais após as correções. Manifesto Portal: bd1d188949dac2b719978c55510ed4c17524d07f37b70e55063f9058620c80f2; 40 payloads privados.

Exports/SQL próprios dos agentes também foram reexecutados na suite final. Seus resultados individuais não foram usados como substituto da integração HTTP/WEB do parent.

## Acessibilidade e limites

Axe foi aplicado ao PDV e registrou `color-contrast` (serious, um nó), `landmark-main-is-top-level`, `landmark-no-duplicate-main` e `landmark-unique` (moderate, um nó cada). São pendências abertas; não foi reportado “a11y aprovada”. Screenshots confirmam layout, não conformidade integral.

Ainda sem evidência de execução Linux, LAN/certificado confiável, 24h contínuas, restore completo, falha de energia, TEF/fiscal, impressão produtiva, sync cloud ou conformidade legal de ponto. Gestão humana/cloud é bloqueada explicitamente na composição.

O backup é somente do journal; hash não é assinatura. O fence protege criação com a **mesma chave** após mudança de sessão, não impede repetir a venda com uma chave diferente e não transforma duas transações em exactly-once.

## Artefato local

Projeto completo instalado em `chefosEdge`, launcher Windows `run-pilot.cmd`, entrypoints source/compilado funcionais. Dados sintéticos do piloto são persistentes e privados em `.data`; testes isolados removem só suas próprias fixtures.
