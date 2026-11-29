import { neon } from '@neondatabase/serverless';

export default async function handler(req, res) {

    if (req.method === 'GET') {
        return res.status(200).json({
            status: 'online',
            service: 'SMS Gateway'
        });
    }

    if (req.method !== 'POST') {
        return res.status(405).json({
            error: 'Method not allowed'
        });
    }

    if (!process.env.SMS_API_KEY || !process.env.DATABASE_URL) {
        return res.status(500).json({
            error: 'Server not configured'
        });
    }

    if (req.headers.authorization !== `Bearer ${process.env.SMS_API_KEY}`) {
        return res.status(401).json({
            error: 'Unauthorized'
        });
    }

    try {
        const body = typeof req.body === 'string'
            ? req.body
            : Buffer.isBuffer(req.body)
                ? req.body.toString('utf8')
                : '';

        const match = body.match(
            /^Type: ([^\r\n]*)\r?\nSender: ([^\r\n]*)\r?\nSIM: ([^\r\n]*)\r?\nTimestamp: (\d+)\r?\nContent: ([\s\S]*)$/
        );

        if (!match || body.length > 20000) {
            return res.status(400).json({
                error: 'Invalid message format'
            });
        }

        const [, type, sender, sim, timestamp, content] = match;

        if (/\b(OTP|verification code|one.time password|passcode|security code|authentication code)\b/i.test(content)) {
            return res.status(200).json({
                success: true,
                skipped: true,
                reason: 'Sensitive message'
            });
        }

        const received_at = new Date(
            Number(timestamp) * 1000
        ).toISOString();

        const sql = neon(process.env.DATABASE_URL);

        await sql`
            INSERT INTO sms_logs
            (type, sender, content, sim, received_at)
            VALUES
            (${type}, ${sender}, ${content}, ${sim}, ${received_at})
        `;

        return res.status(201).json({
            success: true,
            message: 'SMS saved'
        });

    } catch (error) {
        console.error('SMS insertion failed:', error.code || error.name);

        return res.status(500).json({
            error: 'Unable to save message'
        });
    }
}
