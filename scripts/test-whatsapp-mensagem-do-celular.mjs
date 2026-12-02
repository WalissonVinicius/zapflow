/**
 * Resposta que o atendente manda pelo celular entra na conversa como "human", uma vez só,
 * sem disparar resposta automática.
 *   NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-whatsapp-mensagem-do-celular.mjs
 */
import assert from 'node:assert/strict';

if (process.env.NODE_ENV !== 'test' || process.env.ZAPFLOW_TEST_MEMORY !== '1') {
  throw new Error('Execute com NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 para usar o banco isolado em memória.');
}

const { db } = await import('../server/db.mjs');
const { recordOutgoingFromPhone } = await import('../server/inbound.mjs');
const conversa = (phone) =>
  db.prepare('SELECT m.sender, m.agent_name, m.body FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE c.phone = ? ORDER BY m.rowid').all(phone);

const out = recordOutgoingFromPhone({ phone: '+55 66 90000-0020', text: 'Bom dia! Seu pedido sai às 15h.', waId: 'wamid.CEL1' });
assert.ok(out?.messageId);
recordOutgoingFromPhone({ phone: '+55 66 90000-0020', text: 'Bom dia! Seu pedido sai às 15h.', waId: 'wamid.CEL1' });

const msgs = conversa('5566900000020');
assert.equal(msgs.length, 1, 'salva uma vez, mesmo entregue duas vezes, e sem resposta automática');
assert.equal(msgs[0].sender, 'human');
assert.equal(msgs[0].agent_name, 'Celular');

console.log('✅ Mensagem enviada pelo celular entra na conversa.');
