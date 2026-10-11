# ChefOS Edge · Conectividade e reconexão

**Estado:** contrato proposto, sem implementação. [UI](01-ux-ui-central-edge.md) · [Realtime](04-realtime-local.md).

## Cinco eixos independentes

1. Processo/serviço, PostgreSQL e Core local.
2. Cliente → Edge: endpoint, LAN, identidade TLS e sessão operacional.
3. Realtime: canal, cursor aplicado, última reconciliação e backlog local.
4. Edge → cloud: transporte, TLS, autenticação e capacidade do conector.
5. Autorização da unidade/node: grant, identidade, writer epoch e política temporal.

`navigator.onLine` é somente um indício; não prova acesso ao Core, cloud, banco ou autorização. Health TCP também não prova serviço pronto. Cada leitura tem horário, origem e motivo não secreto; dados antigos devem ser marcados como stale.

## Estados e recuperação

| Falha | Estado | Recuperação | Operação |
|---|---|---|---|
| WAN/cloud fora, LAN/Edge válidos | Cloud offline | Backoff e botão reconectar cloud | Operação local autorizada continua |
| SSE interrompido, HTTP local disponível | Realtime degradado | Retomar cursor, snapshot/reconciliação e fallback | Escrita HTTP pode continuar; mostrar atraso |
| Wi-Fi/LAN ou Edge inacessível | Local indisponível | Descobrir endpoint conhecido e validar identidade novamente | Não confirmar efeitos sem commit local |
| Certificado/tenant/epoch inesperado | Identidade recusada | Intervenção/pareamento legítimo | Não trocar silenciosamente de servidor |
| Sessão/PIN/grant inválido ou vencido | Autorização requerida | Fluxo oficial de sessão/renovação | Sem bypass nem retry infinito |
| Banco/disco/observação temporal inseguros | Operação bloqueada | Diagnóstico e recuperação autorizada | Não afirmar “Pronto” só porque HTTPS respondeu |
| Conector ausente | Sync não configurado | Configuração legítima após implementação | Não tratar ausência como nuvem caída |

Backoff exponencial bounded com jitter, um reconector por alvo e execução manual rate-limited. Bons sinais antecipam nova tentativa, mas não criam conexões concorrentes nem loops por dispositivo. O gestor deve conseguir testar/reconectar nuvem e cliente sem reiniciar o banco.

## Escritas e resposta incerta

GETs podem ser repetidos após verificar sessão/escopo. Um POST operacional só pode ser repetido com a mesma chave, payload, identidade e regras de replay. Persistir o resultado de comando no Edge antes de sinalizar sucesso. Se ACK/resposta se perdeu, consultar o recibo autorizado ou repetir segundo o contrato; nunca gerar nova venda para “recuperar”.

Preservar o fence atual `EDGE_COMMAND_SESSION_CHANGED`: uma nova sessão de funcionário não legitima replay automático de um comando anterior. Após re-login, comandos incertos ficam em reconciliação/revalidação; não transplantar operador/token no envelope antigo.

Não exibir pagamento eletrônico como recebido por conectividade local. Dinheiro local, autorização online de provider, fiscal e TEF são capacidades distintas.

## Contratos de administração propostos — NÃO existentes

| Método e path sugerido | Finalidade | Proteção |
|---|---|---|
| GET `/edge/admin/status` | Estados separados, capabilities, idade de evidência, grant e versões | Resposta mínima por role; sem credenciais |
| POST `/edge/admin/connections/test` | Testar alvos cadastrados/allowlisted | Admin + CSRF/origin + timeout/limites; sem URL livre/SSRF |
| POST `/edge/admin/cloud/reconnect` | Reabrir integração cloud | Admin, rate limit, sem reset de fila |
| POST `/edge/admin/realtime/reconnect` | Reabrir canal local e reconciliar | Escopo de dispositivo/sessão; sem comando de negócio |

Não atribuir estado saudável a endpoints fictícios. O status inclui `capabilities` para habilitar cada ação apenas quando o serviço existir. Referência atual: `/edge/setup/*` é assistente de bootstrap por arquivos, não API de gestão/sync.

## Autorização/tempo: gate anterior a disponibilidade comercial

A política atual continua no máximo 8 horas de grant assinado. Expiração/rollback não devem liberar operações depois de observer outage/restart sem renovação legítima. A falha de observação deve resultar em estado seguro verificável, e a maior amostra relevante não pode se perder por rollback. É requisito de investigação/decisão: não alegar que o algoritmo atual já satisfaz isso nem aplicar outra correção nesta etapa.

Duração futura offline, comportamento de bloqueio e poderes administrativos locais exigem aprovação expressa. Salvar e informar fatos locais continua obrigatório; vencer autorização não apaga dados nem fila.

## Aceitação futura

Desligar WAN mantendo LAN; interromper/reabrir feed; mudar IP mantendo identidade; recusar outro store/node/certificado; perder ACK de comando; re-login com fence; expirar grant; outage do observer e recuo de relógio; disco cheio; banco fora. Verificar recursos/portas/causa primária no encerramento. Reproduções PG/native e mudanças de código dependem de nova autorização.
