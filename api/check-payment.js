import { neon } from '@neondatabase/serverless';

const BANK_SENDER = 'JD-CANBNK-S';
const SIM_CARD = 'Idea';

function paymentResponse(session) {
    return Response.json({
        status: 'paid',
        received: session.paid_amount / 100,
        required: session.required_amount / 100,
        excess: (
            session.paid_amount - session.required_amount
        ) / 100
    }, {
        headers: { 'Cache-Control': 'no-store' }
    });
}

export default {
    async fetch(request) {
        if (request.method !== 'POST') {
            return Response.json(
                { error: 'Method not allowed' },
                { status: 405 }
            );
        }

        try {
            const { sessionId } = await request.json();

            if (
                typeof sessionId !== 'string' ||
                !/^[0-9a-f-]{36}$/i.test(sessionId)
            ) {
                return Response.json(
                    { error: 'Invalid session' },
                    { status: 400 }
                );
            }

            const sql = neon(process.env.DATABASE_URL);

            const [session] = await sql`
                SELECT *, NOW() > expires_at AS expired
                FROM payment_sessions
                WHERE id = ${sessionId}
            `;

            if (!session) {
                return Response.json(
                    { error: 'Session not found' },
                    { status: 404 }
                );
            }

            if (session.paid_at) {
                return paymentResponse(session);
            }

            if (session.expired) {
                return Response.json({ status: 'expired' });
            }

            const messages = await sql`
                SELECT id, content
                FROM sms_logs
                WHERE type = 'SMS'
                  AND sender = ${BANK_SENDER}
                  AND sim = ${SIM_CARD}
                  AND uploaded_at >= ${session.started_at}
                  AND uploaded_at <= ${session.expires_at}
                  AND received_at >=
                      ${session.started_at}::timestamptz
                      - INTERVAL '1 second'
                  AND received_at <= ${session.expires_at}
                  AND NOT EXISTS (
                      SELECT 1 FROM payment_sessions p
                      WHERE p.matched_sms_id = sms_logs.id
                  )
                ORDER BY uploaded_at ASC
            `;

            for (const sms of messages) {

                // Match the expected Canara Bank credit format.
                const match = sms.content.match(
                    /^Dear Customer,\s*Acct XXX010 credited with INR ([\d,]+)\.(\d{2}) on \d{2}\/\d{2}\/\d{2} from .+?;\s*UPI:(\d+);\s*Bal INR [\d,.]+-CanaraBank\s*$/i
                );

                if (!match) continue;

                const rupees = Number(
                    match[1].replace(/,/g, '')
                );

                const paise = Number(match[2]);
                const amount = rupees * 100 + paise;
                const transactionRef = match[3];

                if (!Number.isSafeInteger(amount)) continue;
                if (amount < session.required_amount) continue;

                try {
                    const [updated] = await sql`
                        UPDATE payment_sessions
                        SET paid_amount = ${amount},
                            matched_sms_id = ${sms.id},
                            transaction_ref = ${transactionRef},
                            paid_at = NOW()
                        WHERE id = ${sessionId}
                          AND paid_at IS NULL
                          AND expires_at >= NOW()
                        RETURNING *
                    `;

                    if (updated) {
                        return paymentResponse(updated);
                    }

                } catch (error) {
                    // A unique constraint prevents transaction reuse.
                    if (error.code === '23505') continue;
                    throw error;
                }
            }

            const [latest] = await sql`
                SELECT *, NOW() > expires_at AS expired
                FROM payment_sessions
                WHERE id = ${sessionId}
            `;

            if (latest.paid_at) {
                return paymentResponse(latest);
            }

            return Response.json({
                status: latest.expired ? 'expired' : 'pending'
            });

        } catch {
            return Response.json(
                { error: 'Payment check failed' },
                { status: 500 }
            );
        }
    }
};
