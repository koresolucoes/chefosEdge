import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, expect, type Page, type Response, type APIResponse } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { startPilotServer } from '../src/runtime/pilot-server.js';

/** All passwords/codes below are freshly generated fictional fixtures, never user logins. */
async function identify(page: Page, name: string, pin: string) {
  await page.getByLabel('Sua Identificação').fill(name);
  await page.getByRole('button', { name: new RegExp(name) }).click();
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Identidade confirmada' })).toBeVisible();
}

test('real Chromium operates the official WEB Portal against the local PostgreSQL Core with cloud requests forbidden', { timeout: 180_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  await mkdir(resolve('test-results/browser-flow'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/browser-test-'));
  const reports = resolve('test-results/browser-flow');
  let pilot: Awaited<ReturnType<typeof startPilotServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const evidence: { steps: string[]; external: string[]; exceptions: string[]; serverFailures: string[]; consoleErrors: string[]; a11y: any[] } = { steps: [], external: [], exceptions: [], serverFailures: [], consoleErrors: [], a11y: [] };
  let page: Page | undefined;
  try {
    pilot = await startPilotServer({ dataDir: directory, dbPort: 55439, databaseName: 'chefos_edge_test_browser', ports: { core: 4470, auth: 4471, management: 4472, operational: 4473 } });
    const accessState = JSON.parse(await readFile(join(directory, 'pilot-access.json'), 'utf8'));
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !['data:', 'blob:'].includes(url.protocol)) {
        evidence.external.push(url.origin); await route.abort('blockedbyclient'); return;
      }
      await route.continue();
    });
    page = await context.newPage();
    page.on('pageerror', error => evidence.exceptions.push(error.message));
    page.on('console', message => { if (message.type() === 'error' && !/server responded with a status of 401/.test(message.text())) evidence.consoleErrors.push(message.text()); });
    page.on('response', response => { if (response.status() >= 500) evidence.serverFailures.push(`${response.status()} ${new URL(response.url()).pathname}`); });
    await page.goto(pilot.config.operationalUrl + '/pos');
    await expect(page.getByRole('heading', { name: 'Configurar dispositivo' })).toBeVisible();
    assert.ok((await page.evaluate(() => getComputedStyle(document.body).fontFamily)).includes('Inter'), 'the official theme CSS must parse and apply, not just be served with HTTP 200');
    evidence.steps.push('UI real abre sem nuvem');
    await page.getByLabel('Código de configuração').fill(accessState.web.pdv.code);
    await page.getByRole('button', { name: 'Ativar dispositivo' }).click();
    await page.getByRole('button', { name: 'Identificar funcionário' }).click();
    await expect(page.getByLabel('Sua Identificação')).toBeVisible();
    evidence.steps.push('WEB pareado com cookie Secure/HttpOnly');
    const cookies = await context.cookies(pilot.config.coreUrl);
    assert.ok(cookies.some(cookie => cookie.name === '__Host-chefos-device' && cookie.httpOnly && cookie.secure && cookie.sameSite === 'Strict'));
    await identify(page, pilot.manifest.employees.pdv.name, accessState.employees.pdv.pin);
    evidence.steps.push('PIN real e jornada WORKING reconhecidos');
    await page.getByRole('button', { name: 'Entrar no sistema' }).click();
    await expect(page.getByRole('heading', { name: 'PDV e Mesas', exact: true })).toBeVisible();
    await page.screenshot({ path: join(reports, 'pdv-desktop.png'), fullPage: true });
    const audit = await new AxeBuilder({ page }).analyze();
    evidence.a11y.push({ screen: 'PDV', violations: audit.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length })) });
    evidence.steps.push('PDV autenticado exibido');
    await page.goto(pilot.config.operationalUrl + '/cashier');
    await page.getByRole('button', { name: 'Abrir caixa', exact: true }).click();
    await page.getByLabel('Fundo de caixa').fill('10,00');
    await page.getByRole('dialog', { name: 'Abrir caixa', exact: true }).getByRole('button', { name: 'Abrir caixa', exact: true }).click();
    await expect(page.getByText('Caixa aberto.', { exact: true })).toBeVisible();
    evidence.steps.push('Caixa aberto pela UI com fundo de 1000 centavos');
    await page.goto(pilot.config.operationalUrl + '/pos');
    await page.getByRole('button', { name: 'Venda rápida', exact: true }).click();
    await page.getByRole('button', { name: /TEST_EDGE Prato\b/ }).click();
    await page.getByRole('dialog', { name: 'TEST_EDGE Prato' }).getByRole('button', { name: /Adicionar Item/ }).click();
    const createdResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/v1/stores/${pilot!.manifest.storeId}/orders`);
    await page.getByRole('button', { name: 'Enviar', exact: true }).click();
    const created = await createdResponse;
    assert.equal(created.status(), 201);
    const sale = await created.json();
    assert.equal(sale.total_cents, '1234');
    const saleKey = created.request().headers()['idempotency-key'];
    const saleBody = created.request().postDataJSON();
    assert.ok(saleKey, 'official Portal must generate a stable command key');
    const replay = await context.request.post(created.url(), { headers: { origin: pilot.config.operationalUrl, 'idempotency-key': saleKey }, data: saleBody });
    assert.equal(replay.status(), 201);
    assert.equal((await replay.json()).id, sale.id);
    evidence.steps.push('Retry WEB na mesma sessão devolve a venda original');
    await expect(page.getByRole('button', { name: 'Fechar Conta', exact: true })).toBeEnabled();
    await page.screenshot({ path: join(reports, 'pdv-order-desktop.png'), fullPage: true });
    evidence.steps.push('Venda única enviada ao Core pelo PDV: 1234 centavos');
    const kitchenContext = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    await kitchenContext.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !['data:', 'blob:'].includes(url.protocol)) { evidence.external.push(url.origin); await route.abort('blockedbyclient'); return; }
      await route.continue();
    });
    const kitchen = await kitchenContext.newPage();
    kitchen.on('pageerror', error => evidence.exceptions.push(error.message));
    kitchen.on('response', response => { if (response.status() >= 500) evidence.serverFailures.push(`${response.status()} ${new URL(response.url()).pathname}`); });
    await kitchen.goto(pilot.config.operationalUrl + '/kds');
    await kitchen.getByLabel('Código de configuração').fill(accessState.web.kds.code);
    await kitchen.getByRole('button', { name: 'Ativar dispositivo' }).click();
    await kitchen.getByRole('button', { name: 'Identificar funcionário' }).click();
    await identify(kitchen, pilot.manifest.employees.kds.name, accessState.employees.kds.pin);
    await kitchen.getByRole('button', { name: 'Entrar no sistema' }).click();
    await kitchen.getByRole('button', { name: 'Iniciar', exact: true }).click();
    await kitchen.getByRole('button', { name: 'Pronto', exact: true }).click();
    await kitchen.screenshot({ path: join(reports, 'kds-ready-desktop.png'), fullPage: true });
    await kitchen.getByRole('button', { name: 'Ver expedição', exact: true }).click();
    const deliveredResponse = kitchen.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/transition'));
    await kitchen.getByRole('button', { name: 'Expedir', exact: true }).click();
    const deliveredReply = await deliveredResponse;
    assert.equal(deliveredReply.status(), 200);
    assert.equal((await deliveredReply.json()).order.production_status, 'COMPLETED');
    evidence.steps.push('KDS em outro browser autenticado: iniciar, pronto, expedir');
    await page.goto(pilot.config.operationalUrl + '/cashier');
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await page.getByRole('button', { name: 'Dinheiro', exact: true }).click();
    await page.getByLabel('Valor deste pagamento', { exact: true }).fill('15,00');
    await page.getByRole('button', { name: 'Adicionar pagamento' }).click();
    const paymentResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/payments'));
    await page.getByRole('button', { name: 'Registrar recebimento' }).click();
    const paymentReply = await paymentResponse;
    const payment = await paymentReply.json();
    assert.equal(paymentReply.status(), 200, JSON.stringify(payment.error ?? Object.keys(payment)));
    assert.equal(payment.balance_cents, '0');
    assert.equal(payment.payments[0].change_cents, '266');
    await expect(page.getByRole('heading', { name: 'Pagamento registrado', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Voltar ao caixa', exact: true }).click();
    evidence.steps.push('Dinheiro registrado pela UI: troco 266 centavos');
    await page.goto(pilot.config.operationalUrl + '/cashier');
    await page.getByRole('button', { name: 'Gaveta', exact: true }).click();
    await page.getByRole('button', { name: 'Fechar caixa', exact: true }).click();
    await page.getByLabel('Dinheiro contado', { exact: true }).fill('22,34');
    const closingResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/close'));
    await page.getByRole('dialog', { name: 'Conferir e fechar caixa' }).getByRole('button', { name: 'Fechar caixa', exact: true }).click();
    const closing = await (await closingResponse).json();
    assert.equal(closing.cashier.expected_cents, '2234');
    assert.equal(closing.cashier.variance_cents, '0');
    await expect(page.getByRole('heading', { name: 'Caixa fechado', exact: true })).toBeVisible();
    await page.screenshot({ path: join(reports, 'cashier-closed-desktop.png'), fullPage: true });
    evidence.steps.push('Caixa fechado pela UI: esperado 2234 centavos, variância zero');
    await page.getByRole('button', { name: 'Meu ponto', exact: true }).click();
    await expect(page.getByRole('heading', { name: `Olá, ${pilot.manifest.employees.pdv.name}` })).toBeVisible();
    await page.screenshot({ path: join(reports, 'point-desktop.png'), fullPage: true });
    for (const action of [
      { label: 'Início do intervalo', code: 'BREAK_START', status: 'ON_BREAK' },
      { label: 'Fim do intervalo', code: 'BREAK_END', status: 'WORKING' },
    ]) {
      await page.getByRole('button', { name: action.label, exact: true }).click();
      await page.getByLabel('PIN para ponto').fill(accessState.employees.pdv.pin);
      const punchResponse: Promise<Response> = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/operational/attendance/punch');
      await page.getByRole('dialog', { name: 'Confirmar ' + action.label.toLowerCase() }).getByRole('button', { name: 'Confirmar', exact: true }).click();
      const punchReply: Response = await punchResponse;
      assert.equal(punchReply.status(), 200);
      const punch = await punchReply.json();
      assert.equal(punch.action, action.code); assert.equal(punch.status, action.status);
      await expect(page.getByRole('dialog', { name: 'Marcação registrada' })).toBeVisible();
      await page.keyboard.press('Escape');
      if (action.status === 'ON_BREAK') {
        const denied: APIResponse = await context.request.get(pilot.config.coreUrl + `/v1/stores/${pilot.manifest.storeId}/pos/catalog`, { headers: { origin: pilot.config.operationalUrl } });
        assert.equal(denied.status(), 404); assert.equal((await denied.json()).error.code, 'STORE_NOT_FOUND');
        evidence.steps.push('Intervalo real bloqueia o PDV no Core');
      }
    }
    evidence.steps.push('Ponto pela UI: intervalo e retorno com nova confirmação de PIN');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(reports, 'point-mobile.png'), fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'point must not overflow the mobile viewport');
    await page.goto(pilot.config.operationalUrl + '/pos');
    await expect(page.getByRole('heading', { name: 'PDV e Mesas', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Venda rápida', exact: true })).toBeEnabled();
    await page.screenshot({ path: join(reports, 'pdv-mobile.png'), fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'PDV must not overflow the mobile viewport');
    await page.goto(pilot.config.operationalUrl + '/cashier');
    await expect(page.getByRole('heading', { name: 'Caixa fechado', exact: true })).toBeVisible();
    await page.screenshot({ path: join(reports, 'cashier-mobile.png'), fullPage: true });
    await kitchen.setViewportSize({ width: 390, height: 844 });
    await kitchen.screenshot({ path: join(reports, 'kds-mobile.png'), fullPage: true });
    evidence.steps.push('Telas PDV, KDS, ponto e caixa exercitadas em desktop e mobile');
    const accessDenied = await kitchenContext.request.get(pilot.config.coreUrl + `/v1/stores/${pilot.manifest.storeId}/cashier/current`, { headers: { origin: pilot.config.operationalUrl } });
    assert.equal(accessDenied.status(), 403);
    evidence.steps.push('Operador de cozinha não obtém acesso ao caixa');
    const relogin = await context.request.post(pilot.config.coreUrl + '/v1/operational/login', { headers: { origin: pilot.config.operationalUrl }, data: { employee_id: pilot.manifest.employees.pdv.id, pin: accessState.employees.pdv.pin } });
    assert.equal(relogin.status(), 200);
    const staleReplay = await context.request.post(created.url(), { headers: { origin: pilot.config.operationalUrl, 'idempotency-key': saleKey }, data: saleBody });
    assert.equal(staleReplay.status(), 409);
    assert.equal((await staleReplay.json()).error.code, 'EDGE_COMMAND_SESSION_CHANGED');
    const singleSale = await context.request.get(created.url(), { headers: { origin: pilot.config.operationalUrl } });
    assert.equal(singleSale.status(), 200);
    const listing = await singleSale.json();
    assert.equal(listing.orders.length, 1); assert.equal(listing.orders[0].id, sale.id); assert.equal(listing.has_more, false);
    evidence.steps.push('Re-login WEB: retry antigo bloqueado com 409; uma única venda permanece');
    const pointBackup = await pilot.backupAttendance();
    const { verifyAttendanceJournalBackup } = await import('../src/runtime/attendance-journal.js');
    assert.deepEqual(await verifyAttendanceJournalBackup(pointBackup.path), pointBackup.receipt);
    assert.equal(pointBackup.receipt.count, 4, 'journal must include initial punches, interval and return');
    evidence.steps.push('Journal de ponto integrado: quatro eventos e backup relido/verificado');
    assert.deepEqual(evidence.external, []);
    assert.deepEqual(evidence.exceptions, []);
    assert.deepEqual(evidence.serverFailures, []);
    assert.deepEqual(evidence.consoleErrors, []);
  } catch (error) {
    if (page) {
      await page.screenshot({ path: join(reports, 'failure.png'), fullPage: true }).catch(() => {});
      await writeFile(join(reports, 'failure-dom.txt'), await page.locator('body').innerText().catch(() => 'DOM unavailable'));
    }
    throw error;
  } finally {
    await writeFile(join(reports, 'report.json'), JSON.stringify(evidence, null, 2));
    await browser?.close(); await pilot?.stop(); await rm(directory, { recursive: true, force: true });
  }
});
