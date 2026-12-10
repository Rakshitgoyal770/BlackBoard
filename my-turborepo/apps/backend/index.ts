import 'dotenv/config';
import { AccessToken } from 'livekit-server-sdk';
import express from 'express';
import { prisma } from '@repo/db';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import cors from 'cors'
import { secretKey } from './config';
import middleware from './middleware';
const app = express();
const PORT = Number(process.env.PORT ?? 5000);
const BCRYPT_ROUNDS = 10;
// Whiteboard history sent to a client when it opens a room (the newest shapes).
const HISTORY_LIMIT = 2000;

/**
 * Check a login password against what is stored.
 * Accounts created before hashing was added still hold the plain password: those are
 * accepted once and upgraded to a bcrypt hash on the spot, so nobody has to re-register.
 */
async function passwordMatches(userId: string, password: string, stored: string): Promise<boolean> {
    if (stored.startsWith('$2')) {
        return bcrypt.compare(password, stored);
    }

    if (stored !== password) {
        return false;
    }

    await prisma.user.update({
        where: { id: userId },
        data: { password: await bcrypt.hash(password, BCRYPT_ROUNDS) },
    });
    return true;
}
const ALLOWED_ORIGIN = process.env.CORS_ORIGIN ?? '*';

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', ALLOWED_ORIGIN === '*' ? '*' : ALLOWED_ORIGIN);
    res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }

    next();
});

app.use(cors({
    origin: ALLOWED_ORIGIN === '*' ? '*' : ALLOWED_ORIGIN,
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


app.get('/', (req, res) => {
    res.send('Hello World!');
})

app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
})

app.post('/SignUp', async (req, res) => {
    const username = req.body.username;
    const password = req.body.password;

    if (!username || !password) {
        return res.status(400).send('username and password are required');
    }

    try {
        let user = await prisma.user.findFirst({ where: { username } });
        if (user) {
            return res.status(409).send('User already exists');
        }

        // Store only a bcrypt hash, never the password itself.
        const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

        user = await prisma.user.create({
            // @ts-ignore
            data: {
                username: username,
                password: passwordHash,
                name: username,
                email: `${username}@local.dev`
            }
        });

        res.status(201).send({ userId: user.id });
    } catch (error) {
        console.error('SignUp error - full details:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
            meta: (error as any)?.meta,
            stack: error instanceof Error ? error.stack : undefined,
        });
        res.status(500).send('Internal server error during signup');
    }
})

app.post('/Login', async (req, res) => {
    const username = req.body.username;
    const password = req.body.password;

    if (!username || !password) {
        return res.status(400).send('username and password are required');
    }

    try {
        const user = await prisma.user.findFirst({ where: { username } });

        if (!user || !(await passwordMatches(user.id, password, user.password))) {
            return res.status(401).send('Invalid username or password');
        }

        const token = jwt.sign({ UserId: user.id }, secretKey, { expiresIn: '1h' });
        res.send({ token });
    } catch (error) {
        console.error('Login error - full details:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
            meta: (error as any)?.meta,
            stack: error instanceof Error ? error.stack : undefined,
        });
        res.status(500).send('Internal server error during login');
    }
})

app.post('/rooms', middleware, async (req, res) => {
    const userId = (req as any).userId;
    const { name } = req.body;

    if (!name) {
        return res.status(400).send('Room name is required');
    }

    try {
        const room = await prisma.room.create({
            data: {
                slug: name,
                adminId: userId
            }
        });

        res.status(201).json({
            roomId: room.id
        });

    } catch (error) {
        console.error('Error creating room:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
            meta: (error as any)?.meta,
        });
        res.status(500).send('Error creating room');
    }
});

app.get('/rooms/:roomId', middleware, async (req, res) => {
    const roomId = Number(req.params.roomId);

    if (!Number.isInteger(roomId)) {
        return res.status(400).send('Invalid room id');
    }

    try {
        const room = await prisma.room.findUnique({
            where: { id: roomId },
            include: {
                admin: {
                    select: {
                        id: true,
                        username: true,
                        name: true
                    }
                }
            }
        });

        if (!room) {
            return res.status(404).send('Room not found');
        }

        res.json({
            id: room.id,
            slug: room.slug,
            createdAt: room.createdAt,
            admin: room.admin
        });
    } catch (error) {
        console.error('Error fetching room:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
        });
        res.status(500).send('Error fetching room');
    }
});

app.get('/rooms/:roomId/messages', middleware, async (req, res) => {
    const roomId = Number(req.params.roomId);

    if (!Number.isInteger(roomId)) {
        return res.status(400).send('Invalid room id');
    }

    try {
        const room = await prisma.room.findUnique({
            where: { id: roomId },
            select: { id: true }
        });

        if (!room) {
            return res.status(404).send('Room not found');
        }

        // Take the NEWEST rows (desc) and flip them back to drawing order below.
        // Sorting ascending with a limit returned the oldest shapes and dropped recent ones.
        const newestFirst = await prisma.chat.findMany({
            where: { roomId },
            orderBy: { id: 'desc' },
            take: HISTORY_LIMIT,
            include: {
                user: {
                    select: {
                        id: true,
                        username: true,
                        name: true
                    }
                }
            }
        });

        const messages = newestFirst.reverse();

        res.json(
            messages.map((chat) => ({
                id: chat.id,
                message: chat.message,
                createdAt: chat.createdAt,
                roomId: chat.roomId,
                userId: chat.userId,
                username: chat.user.username,
                name: chat.user.name
            }))
        );
    } catch (error) {
        console.error('Error fetching messages:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
        });
        res.status(500).send('Error fetching messages');
    }
});


app.post('/video-token', middleware, async (req, res) => {
    const userId = (req as any).userId;
    const { roomId } = req.body;
    const livekitApiKey = process.env.LIVEKIT_API_KEY?.trim();
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET?.trim();
    const livekitUrl = process.env.LIVEKIT_URL?.trim();

    if (!roomId) {
        return res.status(400).send('roomId is required');
    }

    if (!livekitApiKey || !livekitApiSecret || !livekitUrl) {
        return res.status(500).send('LiveKit server is not configured.');
    }

    if (!/^wss?:\/\//i.test(livekitUrl)) {
        return res.status(500).send('LIVEKIT_URL must be a websocket URL, for example wss://<domain>.livekit.cloud');
    }

    try {
        // Reuse your existing room lookup to confirm the room exists
        const room = await prisma.room.findUnique({ where: { id: Number(roomId) } });
        if (!room) {
            return res.status(404).send('Room not found');
        }

        // The display name shown on each video tile (without it, tiles showed the user's UUID).
        const user = await prisma.user.findUnique({
            where: { id: String(userId) },
            select: { username: true, name: true },
        });

        const at = new AccessToken(
            livekitApiKey,
            livekitApiSecret,
            { identity: String(userId), name: user?.username || user?.name || undefined }
        );

        at.addGrant({
            roomJoin: true,
            room: `room-${roomId}`, // namespace it so it doesn't collide with other apps
        });

        const token = await at.toJwt();
        res.json({ token, url: livekitUrl });
    } catch (error) {
        console.error('Error generating video token:', {
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
        });
        res.status(500).send('Error generating video token');
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`server is running on port ${PORT}`);
})