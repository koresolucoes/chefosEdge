# ChefOS Edge · Sincronização manual e verificação

**Estado:** arquitetura proposta. O conector descrito **não existe hoje** e não foi executado. [Estado](00-estado-atual.md) · [Reconexão](02-conectividade-reconexao.md).

## Separar três coisas

1. Bootstrap/renovação de vínculo e autorização por bundle cifrado.
2. Realtime local para telas operacionais acompanharem fatos confirmados no Edge.
3. Replicação Edge↔cloud de dados/fatos e atualizações versionadas.

Download/importação de bundle não é sincronização geral. SSE não é replicação financeira. O Core já tem outbox de metadados e inbox/sync_runs de integração merchant; isso não implica conector Edge disponível. A outbox observada identifica agregado/revisão/evento, não contém por si só toda a fotografia econômica imutável de uma venda.

## Autoridade recomendada por unidade e domínio

| Domínio | Autoridade | Direção da sincronização |
|---|---|---|
| Pedido, produção, ocupação, estoque, pagamento operacional e caixa | Core no Edge principal | Fatos locais → espelho de leitura/auditoria cloud |
| Ponto operacional | Core/journal local | Fatos locais → histórico cloud, sem replay de punch contra estado atual |
| Identidade, equipe, cargos/PINs provisionados e política offline | Cloud/contrato assinado | Atualização cifrada/versionada → Edge, com reconciliação e invalidação de sessões necessárias |
| Publicação de catálogo/configuração | Configuração cloud proposta | Nova revisão staged/aprovada → Edge, sem modificar economia congelada de pedido anterior |
| Comando remoto sobre operação | Edge continua escritor | Cloud encaminha ao Edge quando disponível; não cria segunda transação independente |
| Pagamento externo/fiscal/TEF | Provider/regra própria | Não considerar espelho/ACK de sync confirmação do provider |

Não usar last-write-wins em caixa, estoque, pagamentos ou ponto. Não replicar genericamente todas as tabelas PostgreSQL em dois writers.

## Identidade do escritor e restauração

Definir por unidade um node autorizado e `writer_epoch` verificado no servidor. Headers ou troca de URL não bastam: todos os caminhos de escrita e recepção precisam aplicar o fencing.

Cloud não pode promover outro node enquanto o antigo ainda puder escrever legitimamente offline. Handoff exige parada/fencing efetivo do antigo ou condições de expiração comprovadas pelo contrato temporal aprovado. Restore/node antigo voltando precisa de nova decisão de autoridade, não copiar banco/chave e deixar dois escritores ativos. Fatos antigos não sincronizados ficam preservados para reconciliação, não descartados silenciosamente por epoch divergente.

## Persistência e entrega

Reutilizar regras Core, recibos e journals; criar o mínimo de persistência Edge-owned que faltar. Antes de reutilizar `core_events.outbox`, provar retenção, conteúdo econômico/imutabilidade e ordenação de commit necessários ao conector. Não mudar o significado de `delivered_at` de outro consumidor para representar ACK cloud.

A transação operacional confirma conjuntamente efeito, recibo idempotente e referência/fato durável exportável. O worker nunca é a única memória do evento. Envelope de replicação proposto: versão, unidade, node, epoch, ID de evento/commit, agregado/revisão, dependências, tipo, corte/ordem de commit, dados econômicos mínimos imutáveis e integridade autenticada. Não exportar token, senha, PIN, verificador de PIN ou detalhes pessoais em evento operacional. Provisionamento de credenciais usa canal cifrado separado.

- Entrega **pelo menos uma vez**, com inbox/resultado idempotente no receptor e aplicação atômica com checkpoint.
- ACK após persistência cloud; se ACK se perdeu, repetir o mesmo batch e obter o mesmo recibo, sem venda/cobrança/baixa duplicada.
- Ordenação de commit por unidade/epoch e dependências explicitamente definidas. Sequência SQL comum/timestamp pode ter lacunas e commit fora de ordem. Se usar contador contíguo, ele deve ser transacional; se aceitar gaps, confirmar ranges/IDs de forma explícita.
- Não usar apenas cursor limitado de UI como fonte/retenção de sync. Snapshot inicial precisa de corte consistente, manifesto e catch-up; retenção local não termina antes da confirmação e política de backup aprovadas.
- Cloud grava representação dos fatos originais; não chama “criar pedido” ou “pagar” contra catálogo/estado atual para reconstruir venda antiga.
- Estados duráveis: pending, sending, acknowledged, retryable, quarantined, blocked. Falha fatal mantém fato, motivo e próximo passo.

Edge usa worker local long-lived com estado em PostgreSQL. No lado serverless Vercel, inbox/checkpoints/leases/rate limit ficam em armazenamento externo durável, não em Map global; processamento bounded por request/job, sem pressupor daemon persistente em uma invocação. Evitar broker adicional sem necessidade comprovada.

## Sincronizar agora

1. Verificar identidade, capacidade, autorização de replicação, versão, escopo e writer epoch; ausência de conector aparece como não configurado.
2. Criar ou recuperar `run_id` por chave idempotente do botão; travar/mesclar execução compatível por unidade/node de forma durável.
3. Fixar um corte de fatos confirmados e mostrar direções habilitadas. Novas vendas podem continuar entrando numa próxima janela.
4. Enviar batches bounded, preservando IDs/dependências; gravar recibos/checkpoints.
5. Buscar atualizações de configuração/equipe permitidas, validar assinaturas/revisões e staged/apply na fronteira segura do domínio.
6. Executar ou oferecer verificação do mesmo corte; finalizar como confirmed/partial/blocked/failed, sem “sucesso” quando há item não confirmado.

Parar/pausar depois do batch em voo, respeitando seu recibo. Não reverter negócio já confirmado porque o usuário fechou a tela. Não limpar fila nem repor dados sintéticos por “ressincronizar”. Reprocessamento seleciona itens retryable e mantém suas chaves.

Grant operacional e credencial de replicação são autoridades distintas. Expirar o primeiro não apaga fatos aceitos anteriormente. Recepção de histórico após expiração depende de política explicitamente validada, origem/prova de autorização do fato e credencial de replicação válida — não confiar só em `occurred_at` enviado pelo cliente.

## Verificar sincronização — prova, não só um indicador

Uma checagem fixa unidade/node/epoch, direções, domínios, corte e versões. Confronta IDs/recibos confirmados, revisões e manifests canônicos de projeções autorizadas no mesmo corte. Hash/checksum não inclui credenciais ou PII desnecessária, e não substitui autenticação.

Classificar: confirmado até o corte, pendente local, faltante cloud, divergente, incompatível, quarentena ou não verificável. Uma contagem igual de linhas não prova igualdade. Escritas posteriores ao corte não são conflitos; aparecem como pendências de outra janela.

Exibir `last_attempt`, `last_ack`, corte confirmado por direção/domínio, duração da checagem, faltantes e resultado. “Conexão online” não significa “sincronizado”; sucesso parcial não significa unidade inteira atualizada. Checagem não reenvia/completa/cancela venda automaticamente.

## Contratos futuros — paths sugeridos, NÃO implementados

| Método/path | Resultado |
|---|---|
| POST `/edge/admin/sync/runs` | run idempotente, direções, corte, capacidades e estado inicial |
| GET `/edge/admin/sync/runs/:runId` | etapas, recibos, checkpoints, pendências e erros seguros |
| POST `/edge/admin/sync/checks` | checagem no corte, sem efeito de negócio |
| GET `/edge/admin/sync/checks/:checkId` | manifesto e classificação de divergências |
| POST `/edge/admin/sync/retries` | reprocessamento autorizado de IDs selecionados |
| POST `/v1/stores/:storeId/edge-sync/batches` | receptor cloud autenticado, fenced e idempotente, em ambiente isolado aprovado |
| GET `/v1/stores/:storeId/edge-sync/receipts/:batchId` | readback do recibo durável cloud, scoped por unidade/node |

Admin local, CSRF/origin quando WEB, ACLs, rate limit, tamanho/versionamento de payload e auditoria são obrigatórios. Endpoints cloud novos não serão ativados em produção por este plano.

## Aceitação futura

Perder WAN/ACK, repetir batch/botão, concorrência de runs, crash antes/depois do commit, ordem/gaps, nova venda durante corte, divergência de revisão, mudança de equipe/PIN sem sessão transplantada, node antigo/restore, versão incompatível, disco cheio e backlog. Provar ausência de dupla cobrança/baixa/impressão por testes reais e contratos dos efeitos externos; não prometer exactly-once global.
