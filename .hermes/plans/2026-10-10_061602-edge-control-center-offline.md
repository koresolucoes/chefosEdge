# ChefOS Edge · Central de controle e continuidade offline

**Goal:** evoluir o piloto para servidor local principal com interface clara, ferramentas de reconexão, sincronização manual/verificável, realtime local e preparação Android/LAN.

**Architecture:** reutilizar Core + PostgreSQL + Portal oficiais. Edge como escritor operacional da unidade; cloud como espelho/gestão conforme domínio. Realtime local e replicação cloud são protocolos distintos, ambos com autorização, persistência e reconciliação explícitas.

**Tech stack:** TypeScript/Node 24, Fastify, PostgreSQL 17, Portal Angular e tokens/assets locais existentes. Não adicionar Next.js/React, broker cloud ou multi-master para obter offline.

**Estado desta entrega:** diagnóstico e especificações sem código; não foram implementadas as melhorias. Fontes permanecem congeladas, sem deploy/commit/push. Os critérios abaixo são futuros, não testes aprovados.

## Estado real

Piloto local existente, ainda não homologado para unidade real. Auditoria repetida somente leitura: 67/67 arquivos de teste, 373 pass/6 fail/1 cancelled; typecheck/build 0, suplemento compilado 5/5 separado e 2 reviews false. Nas portas conhecidas o Edge não responde agora. Vínculo efetivo de teste/Matriz, sync cloud geral, LAN/Android e EXE final não estão concluídos.

**Descoberta importante:** Core já tem SSE e eventos persistidos; Portal já tem reconexão/fallback/reconciliação. Não precisamos criar realtime do zero. Falta consolidar, tornar observável e homologar uso multi-dispositivo. O assistente atual por bundles não é sincronização geral.

## Especificações por domínio

1. [Estado e evidências](system-spec/edge-control-center/00-estado-atual.md).
2. [Visual e Central Edge](system-spec/edge-control-center/01-ux-ui-central-edge.md).
3. [Conectividade e reconexão](system-spec/edge-control-center/02-conectividade-reconexao.md).
4. [Sincronização manual e verificação](system-spec/edge-control-center/03-sincronizacao-e-verificacao.md).
5. [Realtime offline local](system-spec/edge-control-center/04-realtime-local.md).
6. [Android e gateway LAN](system-spec/edge-control-center/05-android-e-lan.md).
7. [Fases, validação e aprovações](system-spec/edge-control-center/06-entrega-validacao.md).

## Experiência proposta

Uma Central Edge com visão de Servidor/Banco, Nuvem, Realtime, Autorização, Pendências e última confirmação. Ações: testar conexões, reconectar feed, reconectar nuvem, sincronizar agora, verificar sincronização e reprocessar itens elegíveis. Operador continua em PDV/KDS/Caixa/Ponto com badge discreto; administração fica no console, com capacidade própria a definir.

Nenhuma métrica ou botão anuncia uma funcionalidade inexistente. “Sem nuvem — operação local ativa” é diferente de “Sem conexão com Edge” e de “Autorização vencida”.

## Topologia recomendada

```text
PDV / KDS / Caixa / Ponto / Android futuro
             ⇅ HTTP autorizado + SSE pela rede local
       Gateway local → Core Edge → PostgreSQL local
                                      ⇅ fatos/recibos duráveis
                       conector Edge ↔ cloud, quando disponível
```

Android no restaurante deve usar o mesmo escritor local também com internet. Fallback por URL sem autoridade/fencing pode duplicar operações. Sem LAN/Edge acessível, app não confirma venda/caixa/ponto por cache. Offline independente de cada celular fica fora desta fase.

## Próxima etapa recomendada

F0: autorizar investigação limitada das causas restantes e da política temporal/administrativa, sem quarta correção automática. Depois decidir um escopo bounded de implementação/revisão. Em seguida: Central + realtime consolidado → sync manual/verificação → LAN/Android → distribuição/restore homologados.

A validade offline atual segue o contrato assinado de até 8 horas; não se amplia nem se desabilitam guards nesta etapa. Reproduções nativas, correções, endpoint test-only, instalação e publicação exigem autorização específica.
