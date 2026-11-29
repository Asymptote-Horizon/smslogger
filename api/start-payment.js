import { neon } from '@neondatabase/serverless';
import { randomUUID } from 'node:crypto';

export default {
    async fetch(request) {
        if (request.method !== 'POST') {
            return Response.json(
                { error: 'Method not allowed' },
                { status: 405 }
            );
        }

        try {
            const sql = neon(process.env.DATABASE_URL);
            const id = randomUUID();

            // Price in paise: 100 = Rs. 1
            const amount = 100;

            const [session] = await sql`
                INSERT INTO payment_sessions
                    (id, required_amount, expires_at)
                VALUES
                    (${id}, ${amount}, NOW() + INTERVAL '60 seconds')
                RETURNING id, required_amount, expires_at
            `;

            return Response.json(session, {
                headers: { 'Cache-Control': 'no-store' }
            });

        } catch {
            return Response.json(
                { error: 'Could not create payment session' },
                { status: 500 }
            );
        }
    }
};
