import { neon } from '@neondatabase/serverless';

const BANK_SENDERS = [
    'AD-MAHABK-S',
    'bank_of_maharashtra_evlh26ef_agent@rbm.goog',
    'JD-CANBNK-S'
];

const TEST_MODE = process.env.PAYMENT_TEST_MODE === 'true';

const TEST_SENDERS = (
    process.env.PAYMENT_TEST_SENDERS || ''
).split(',').map(s => s.trim()).filter(Boolean);

const ALLOWED_SENDERS = TEST_MODE
    ? TEST_SENDERS
    : BANK_SENDERS;

function parsePayment(content) {

    // Supports both:
    // credited with INR 1.00
    // credited with Rs. 1002.00

    const amountMatch = content.match(
        /\bcredited\s+with\s+(?:INR|Rs\.?|₹)\s*([\d,]+)(?:\.(\d{1,2}))?(?![\d.])/i
    );

    if (!amountMatch) return null;

    const rupees = Number(
        amountMatch[1].replace(/,/g, '')
    );

    const paise = Number(
        (amountMatch[2] || '').padEnd(2, '0')
    );

    const amount = rupees * 100 + paise;

    if (!Number.isSafeInteger(amount) || amount <= 0) {
        return null;
    }

    // Supports both UPI and RRN references.
    const refMatch = content.match(
        /\b(?:UPI|RRN)\s*:\s*(\d{6,30})\b/i
    );

    if (!refMatch) return null;

    // Match either of your bank account suffixes.
    const accountMatch = content.match(
        /\b(?:Acct|A\/c)\s+(?:XXX010|X8546)\b/i
    );

    if (!accountMatch) return null;

    return {
        amount,
        transactionRef: refMatch[1]
    };
}

function paymentResponse(session) {
    return Response.json({
        status: 'paid',
        received: session.paid_amount / 100,
        required: session.required_amount / 100,
        excess: (
            session.paid_amount -
            session.required_amount
        ) / 100,
        test: TEST_MODE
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
                SELECT *,
                    NOW() > expires_at AS expired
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
                return Response.json({
                    status: 'expired'
                });
            }

            const messages = await sql`
                SELECT id, sender, content
                FROM sms_logs
                WHERE type = 'SMS'
                  AND uploaded_at >= ${session.started_at}
                  AND uploaded_at <= ${session.expires_at}
                  AND received_at >=
                      ${session.started_at}::timestamptz
                      - INTERVAL '2 seconds'
                  AND received_at <= ${session.expires_at}
                  AND NOT EXISTS (
                      SELECT 1
                      FROM payment_sessions p
                      WHERE p.matched_sms_id = sms_logs.id
                  )
                ORDER BY uploaded_at ASC
            `;

            for (const sms of messages) {

                const sender = sms.sender.trim().toLowerCase();

                const allowed = ALLOWED_SENDERS.some(
                    s => s.toLowerCase() === sender
                );

                if (!allowed) continue;

                const payment = parsePayment(sms.content);

                if (!payment) continue;

                if (
                    payment.amount <
                    session.required_amount
                ) continue;

                const reference = TEST_MODE
                    ? `test:${payment.transactionRef}`
                    : payment.transactionRef;

                try {
                    const [updated] = await sql`
                        UPDATE payment_sessions
                        SET paid_amount = ${payment.amount},
                            matched_sms_id = ${sms.id},
                            transaction_ref = ${reference},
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
                    if (error.code === '23505') continue;
                    throw error;
                }
            }

            const [latest] = await sql`
                SELECT *,
                    NOW() > expires_at AS expired
                FROM payment_sessions
                WHERE id = ${sessionId}
            `;

            if (latest.paid_at) {
                return paymentResponse(latest);
            }

            return Response.json({
                status: latest.expired
                    ? 'expired'
                    : 'pending'
            });

        } catch (error) {
            console.error('Payment check error:', error.message);

            return Response.json(
                { error: 'Payment check failed' },
                { status: 500 }
            );
        }
    }
};
