# ChefOS Edge · Android e rede local

**Estado:** preparação arquitetural para fase futura; Android/LAN não implementados nem homologados. [Realtime](04-realtime-local.md) · [Autoridade/sync](03-sincronizacao-e-verificacao.md).

## Objetivo

Apps Android autorizados usam o mesmo Core local para pedidos, KDS, caixa e ponto quando a WAN/cloud cair, desde que consigam alcançar Edge pela LAN e a autorização esteja válida. O app não vira um banco/servidor principal independente.

Decisão já existente: Edge é servidor principal da operação na unidade. Portanto, no restaurante, **usar Edge como escritor também com internet**, e cloud como espelho/gestão remota conforme domínio. Isso evita fazer uma venda na cloud e outra no Edge numa transição automática por timeout.

Se um app atual for cloud-first, migrar seu contrato/roteamento e comprovar fencing antes de oferecer fallback operacional. Perder sinal de internet sozinho não autoriza eleger outro writer.

## Gateway LAN — pré-requisito

Hoje Core/Portal/proxy/assistente exigem 127.0.0.1/localhost; não basta alterar bind para 0.0.0.0.

- Manter PostgreSQL, migrator e serviços internos em loopback; publicar somente gateway HTTPS/Portal/API estritamente necessário na interface LAN autorizada.
- Configurar nomes/hosts/origins explícitos, proteção contra DNS rebinding, redirects e requests WEB sem origem legítima; Native tem autenticação e política próprias.
- Firewall no perfil privado/interface escolhida, sem UPnP, roteamento público ou acesso WAN por padrão. Painel administrativo não é liberado a todo celular.
- Certificado com SAN/nome corretos e confiança aprovada, persistida por unidade/node; certificado self-signed de desenvolvimento atual não é solução Android de produção.
- Não desligar TLS globalmente, aceitar qualquer certificado ou instalar root CA silenciosamente. Estratégia de CA privada/pinning no app, renovação e recuperação de certificado exigem contrato e teste em dispositivos reais.
- Serviço Windows/boot, parada/backup/restore, disco/energia e identidade do node são gates de disponibilidade; launcher WinForms não é serviço Windows.

## Descoberta e pareamento

mDNS/DNS-SD é recomendação para descoberta, com QR/endereço manual alternativos. Descoberta é um **indício não confiável**: validar fingerprint, unidade, edge_id e epoch provisionados antes de login/comando.

Pareamento local pelo contrato oficial de dispositivos e transporte NATIVE, desafio/code de curta duração e sessão/PIN local. Não transplantar bearer/cookie/sessão cloud. QR não contém senha/PIN ou token operacional de longa duração; desafio de pareamento também é segredo temporário e fica fora dos logs/exportações.

Guardar credenciais de dispositivo com Android Keystore e políticas de sessão apropriadas; dados/cache/fila local protegidos e mínimos. Revogar/rotacionar dispositivo respeita limites de revogação offline. Mudança de IP reconecta à identidade conhecida; outro servidor/store/certificado/epoch exige revalidação, não autoaceite.

A UI Dispositivos da Central mostra nome autorizado, papel/capacidade, último contato, estado local e ações permitidas. “Visto por descoberta” não é “confiável”. Não inferir “conectado” só por uma sessão antiga.

## Realtime e comandos

Reutilizar SSE por HTTP autenticado e retomada por cursor, com biblioteca Android apropriada à base existente do app. Não escolher novo framework mobile sem inspecionar o repositório Android; stack do app ainda é pergunta aberta.

Lifecycle de foreground/background, suspensão, economia de bateria e Wi-Fi que muda precisam de retomada e snapshot autorizado. Persistir cursor aplicado por store/domínio/sessão, não apenas cursor recebido.

Para comandos: chaves/revisões/identidade preservadas, receipt lookup autorizado quando a resposta for incerta e fence de sessão atual. Cache ou fila de rascunhos não pode informar que uma venda foi aceita antes de confirmação durável do Edge.

## Matriz de falhas

| Cenário | Comportamento esperado |
|---|---|
| Sem cloud, com LAN/Edge/grant válidos | Operação e realtime locais autorizados continuam |
| Cloud volta | Rotas de escrita continuam no Edge; replicação acontece separadamente |
| Android perde LAN | Mostrar último estado confiável e conexão perdida; bloquear confirmação operacional |
| Edge indisponível | Cache somente leitura quando permitido; rascunho opcional não equivale a venda/caixa/ponto confirmado |
| Edge retorna | Validar mesma identidade, reconciliar comandos/cursor antes de liberar interface |
| Grant/sessão expira | Fluxo oficial de renovação/identificação; sem sessão artificial |
| Dois nodes anunciam a unidade | Recusar seleção automática; autoridade/fencing explícitos |

Offline independente por celular, multi-master, hot standby ou uma nova eleição automática do escritor ficam fora desta fase. Se forem desejados depois, precisam de arquitetura e garantias próprias. Fiscal/TEF/Pix dependem do provider e não são liberados por LAN/realtime.

## Homologação futura

Usar dois dispositivos/terminais reais, roteador LAN sem internet, certificados confiáveis, troca de IP, app suspenso/retomado, sessão expirada, ACK perdido, restart do servidor e tentativa cross-store. Provar PDV→KDS→caixa/ponto no escopo autorizado, sem APIs cloud para o fluxo local. Observar latência, recursos/cleanup e persistência após reinício; não anunciar suporte Android antes dessas provas.
