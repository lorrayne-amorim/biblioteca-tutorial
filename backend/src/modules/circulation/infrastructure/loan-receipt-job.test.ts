import { afterAll, expect, test } from "bun:test";
import { api, testCopy } from "#tests/api";
import { testReader } from "#tests/reader-fixtures";
import { createMemorySender, emailSender, type MemorySender } from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { prepareGroups, workOnce } from "../../../infrastructure/queue";
import { createRedis } from "../../../infrastructure/redis";
import { inTransaction } from "../../../infrastructure/transaction";
import type { EmailSender } from "../../../shared/EmailSender";
import { circulationDependencies } from "./dependencies";
import { loanReceiptJob, scheduleLoanReceipt, sendLoanReceipt } from "./loanReceiptJob";
import { brazilianDate } from "./receiptEmail";
import { RegisterLoan } from "../features/register-loan/RegisterLoan";

/*
 * Testes de aceite da atividade. Cada um começa como test.todo: o bun test lista,
 * mas não executa. Quando implementar a parte que um teste cobre, troque
 * test.todo por test e rode a suíte. Não altere o que os testes esperam.
 */

// a suíte roda sem QUEUE_URL; aqui o cliente da fila é explícito, como nos testes da aula
const queue = createRedis(process.env.TEST_QUEUE_URL ?? "redis://fila:6379");
afterAll(() => queue.close());

// sem espera: cada volta do worker lê o que há na fila e devolve o controle ao teste
const workerOptions = { client: queue, consumer: "teste", blockMs: null, retryAfterMs: 300, maxDeliveries: 2 };

/** Um provedor de e-mail fora do ar. */
const failing: EmailSender = {
  async send() {
    throw new Error("provedor de e-mail fora do ar");
  },
};

/** Um empréstimo de um leitor novo, registrado pelo caso de uso, sem passar pela rota: o comprovante ainda não saiu. */
async function newLoan() {
  const reader = await testReader();
  const copy = await testCopy();
  const loan = await inTransaction((tx) => new RegisterLoan(...circulationDependencies(tx)).execute(reader.id, copy.id));
  return { reader, loan };
}

async function receiptSentAt(loanId: number): Promise<Date | null> {
  const [row] = await sql`SELECT comprovante_enviado_em AS "sentAt" FROM emprestimos WHERE id = ${loanId}`;
  return row.sentAt;
}

const sentTo = (sender: MemorySender, address: string) => sender.sent.filter((email) => email.to === address);

test("o stream dos comprovantes pertence à Circulação", () => {
  expect(loanReceiptJob(null).stream).toBe(`${process.env.REDIS_PREFIX ?? "biblioteca"}:circulacao:fila:comprovantes`);
});

test("UC19 API: sem fila, o comprovante sai na hora, para o e-mail do leitor", async () => {
  const reader = await testReader();
  const copy = await testCopy();
  const response = await api("POST", "/emprestimos", { leitorId: reader.id, exemplarId: copy.id });
  expect(response.status).toBe(201);
  const loan = await response.json();
  // a suíte manda os e-mails para a caixa de saída em memória (EMAIL_PROVIDER=memory)
  const received = sentTo(emailSender as MemorySender, reader.email);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ toName: reader.nome, subject: `Comprovante de empréstimo: ${loan.livroTitulo}` });
  expect(received[0]!.text).toContain(`exemplar ${loan.numeroRegistro}`);
  expect(received[0]!.text).toContain(`Devolva até ${brazilianDate(loan.dataPrevistaDevolucao)}`);
  expect(await receiptSentAt(loan.id)).not.toBeNull();
});

test("UC19: com fila, a mensagem leva só o id do empréstimo, e o worker manda o comprovante", async () => {
  const { reader, loan } = await newLoan();
  const sender = createMemorySender();
  const job = loanReceiptJob(sender);
  await prepareGroups([job], queue);
  await scheduleLoanReceipt(loan.id, { client: queue, sender });
  // publicou e voltou: ninguém mandou nada ainda
  expect(sender.sent).toHaveLength(0);
  const [last] = await queue.send("XREVRANGE", [job.stream, "+", "-", "COUNT", "1"]) as [string, string[]][];
  const fields = last![1];
  expect(JSON.parse(fields[fields.indexOf("dados") + 1]!)).toEqual({ loanId: loan.id });
  await workOnce([job], workerOptions);
  expect(sentTo(sender, reader.email)).toHaveLength(1);
  expect(await receiptSentAt(loan.id)).not.toBeNull();
});

test("a mesma mensagem entregue duas vezes manda um e-mail só", async () => {
  const { reader, loan } = await newLoan();
  const sender = createMemorySender();
  const job = loanReceiptJob(sender);
  await job.handle({ loanId: loan.id });
  await job.handle({ loanId: loan.id });
  expect(sentTo(sender, reader.email)).toHaveLength(1);
  expect(await sendLoanReceipt(loan.id, sender)).toBe("já enviado");
});

test("o leitor trocou de e-mail antes do envio: o comprovante vai para o endereço atual", async () => {
  const { reader, loan } = await newLoan();
  const sender = createMemorySender();
  const job = loanReceiptJob(sender);
  await prepareGroups([job], queue);
  await scheduleLoanReceipt(loan.id, { client: queue, sender });
  const newEmail = `${crypto.randomUUID()}@exemplo.com`;
  const update = await api("PUT", `/leitores/${reader.id}`, { nome: reader.nome, cpf: reader.cpf, email: newEmail, telefone: reader.telefone });
  expect(update.status).toBe(200);
  await workOnce([job], workerOptions);
  expect(sentTo(sender, reader.email)).toHaveLength(0);
  expect(sentTo(sender, newEmail)).toHaveLength(1);
});

test("se o provedor falha, a tarefa lança e o comprovante não fica marcado; a nova tentativa envia", async () => {
  const { reader, loan } = await newLoan();
  await expect(loanReceiptJob(failing).handle({ loanId: loan.id })).rejects.toThrow("provedor de e-mail fora do ar");
  expect(await receiptSentAt(loan.id)).toBeNull();
  const sender = createMemorySender();
  await loanReceiptJob(sender).handle({ loanId: loan.id });
  expect(sentTo(sender, reader.email)).toHaveLength(1);
  expect(await receiptSentAt(loan.id)).not.toBeNull();
});

test("sem fila, o comprovante sai na hora; se o provedor falha, pedir o comprovante não lança", async () => {
  const { reader, loan } = await newLoan();
  await scheduleLoanReceipt(loan.id, { client: null, sender: failing });
  expect(await receiptSentAt(loan.id)).toBeNull();
  const sender = createMemorySender();
  await scheduleLoanReceipt(loan.id, { client: null, sender });
  expect(sentTo(sender, reader.email)).toHaveLength(1);
});

test("empréstimo inexistente não manda nada nem lança; mensagem sem o id falha", async () => {
  const sender = createMemorySender();
  expect(await sendLoanReceipt(2147483647, sender)).toBe("empréstimo não encontrado");
  await loanReceiptJob(sender).handle({ loanId: 2147483647 });
  await expect(loanReceiptJob(sender).handle({ loanId: "7" } as never)).rejects.toThrow("sem o id do empréstimo");
  await expect(loanReceiptJob(sender).handle(null as never)).rejects.toThrow("sem o id do empréstimo");
  expect(sender.sent).toHaveLength(0);
});

test("sem remetente configurado, nada é enviado nem marcado", async () => {
  const { loan } = await newLoan();
  expect(await sendLoanReceipt(loan.id, null)).toBe("sem remetente");
  await loanReceiptJob(null).handle({ loanId: loan.id });
  expect(await receiptSentAt(loan.id)).toBeNull();
});

/*
 * Passo 07: para discutir
 *
 * 1. Marcar antes ou depois.
 * Aqui a marca vem depois do envio. Se o processo morrer entre os dois, a coluna
 * continua nula e a mensagem, sem XACK, volta: o leitor recebe o comprovante
 * repetido. Na ordem inversa, a coluna já estaria preenchida, a nova entrega
 * acharia "já enviado", e o leitor não receberia nenhum. Para um comprovante,
 * nenhum é pior: o repetido só incomoda, e o que falta deixa o leitor sem o prazo
 * de devolução. Com uma cobrança no cartão a resposta muda, porque cobrar duas
 * vezes causa prejuízo. Só inverter a ordem também não basta: o certo seria gravar
 * a intenção antes, mandar ao provedor uma chave de idempotência (o id do
 * empréstimo, por exemplo) e consultar o provedor quando o resultado for incerto.
 *
 * 2. O outbox.
 * Se a aplicação cair entre o COMMIT e o XADD, o empréstimo existe, mas a tarefa
 * não: nenhum worker fica sabendo, e o comprovante não sai sozinho. A coluna nula
 * ajuda a achar esses empréstimos, mas não prova o motivo: também está nula em quem
 * ainda espera na fila, foi para a fila de mortas ou é anterior à atividade. A
 * varredura rodaria de tempos em tempos, buscaria os empréstimos com a coluna nula
 * registrados há mais de alguns minutos e publicaria { loanId } de novo. Republicar
 * o que já saiu não manda outro e-mail, por causa do "já enviado", mas uma
 * republicação simultânea à entrega original ainda pode duplicar (pergunta 3).
 * Os empréstimos antigos precisam ficar de fora, senão todos receberiam um
 * comprovante atrasado: com uma data de corte ou marcando-os na migração. Como
 * data_emprestimo só tem o dia, uma coluna com o instante do registro ajudaria. O
 * outbox evita a dúvida: a tarefa é gravada na mesma transação do empréstimo.
 *
 * 3. Dois workers, a mesma mensagem.
 * O XCLAIM impede que dois workers assumam a mesma pendente ao mesmo tempo, mas não
 * sabe se o primeiro ainda trabalha nela. Na minha implementação, o SELECT de
 * comprovante_enviado_em só barra quem chega depois da marca: se os dois lerem nulo,
 * saem dois e-mails. Se o provedor demorasse mais de 10 s, nada impediria isso. O
 * que reduz o risco é o adaptador desistir em 5 s, abaixo dos 10 s da fila: o
 * primeiro worker termina antes de a mensagem poder ir para outro. Não é garantia:
 * o worker lê até 10 mensagens por vez e as executa em sequência, então as do fim
 * do lote podem passar de 10 s esperando, e um envio que estourou os 5 s pode ter
 * sido aceito pelo provedor. O UPDATE ... WHERE comprovante_enviado_em IS NULL
 * RETURNING id antes do envio resolveria a corrida, porque só um worker recebe a
 * linha. O custo é ter de desfazer a marca quando o envio falha: se o processo
 * morrer antes disso, o comprovante se perde; e, se outro worker vir a marca nesse
 * intervalo, ele confirma a mensagem como "já enviado", e a nova tentativa some.
 * Uma reserva com prazo, numa coluna separada da de enviado, evitaria a perda.
 *
 * 4. A fila de mortas.
 * Com o Mailpit de volta, eu leria as mensagens com XRANGE, publicaria cada campo
 * "dados" de novo no stream original com XADD e só depois apagaria a cópia da fila
 * de mortas com XDEL. É seguro porque a mensagem só tem o id, o worker lê o estado
 * atual, e quem já recebeu cai no "já enviado". A exceção é o timeout: se o provedor
 * aceitou o e-mail e a resposta não chegou, o reprocessamento manda um repetido.
 * Já {"loanId":"7"} não faz sentido reprocessar como está: o id é texto, e ela vai
 * falhar sempre. É preciso corrigir quem a publicou e, conferido o empréstimo,
 * publicar { "loanId": 7 }. Quem opera o sistema deveria saber, por um alerta
 * automático quando o XLEN de ...:mortas crescer ou o lag continuar alto, e não por
 * alguém lembrar de olhar o log.
 *
 * 5. O e-mail é dado pessoal.
 * O endereço sai da tabela leitores, passa pela memória do worker (ou do app, sem
 * fila) e pela requisição ao provedor. Fica guardado no Postgres e nos backups dele;
 * no Mailpit, até o contêiner parar; e, num provedor de verdade, no histórico de
 * envios e na caixa do leitor. A fila e o seu volume guardam só o id. A fila de
 * mortas guarda também o texto do erro, e ali mora um risco: o adaptador inclui a
 * resposta do provedor, que poderia citar o endereço, e esse texto vai ainda para o
 * log do worker. A mensagem só com o id evita cópias do dado pessoal no stream, no
 * volume filadata e nos backups dele: excluir ou corrigir o leitor no Postgres não
 * deixa o endereço antigo numa mensagem, e quem só lê a fila não descobre quem é o
 * leitor nem o contato dele.
 */
