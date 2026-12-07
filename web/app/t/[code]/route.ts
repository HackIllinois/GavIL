import { NextResponse, type NextRequest } from "next/server"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { getSession } from "@/lib/api/server"
import { GRANT_COOKIE, PENDING_SCAN_COOKIE } from "@/lib/auth/grant"
import { parseArrivalCode } from "@/lib/judging"
import { PLACARD_RATE_LIMITED } from "@/lib/copy"

/** Table QR links direct staff to the presence confirmation. Judges continue to their assigned evaluation. */
// ponytail: isolate-local fallback capped at 10k keys; production uses the Workers binding.
const memoryRatelimit = new Map<string, { count: number; resetAt: number }>()
const RATELIMIT_WINDOW_MS = 60_000 // 1 minute window
const RATELIMIT_MAX = 600 // generous for a venue behind one NAT
const RATELIMIT_KEYS_MAX = 10_000

type RateLimitResult = {
    success: boolean
    remaining?: number
    resetAt: number
}

function checkMemoryRatelimit(key: string): RateLimitResult {
    const now = Date.now()
    if (
        memoryRatelimit.size >= RATELIMIT_KEYS_MAX &&
        !memoryRatelimit.has(key)
    ) {
        for (const [storedKey, entry] of memoryRatelimit)
            if (entry.resetAt <= now) memoryRatelimit.delete(storedKey)
        if (memoryRatelimit.size >= RATELIMIT_KEYS_MAX)
            memoryRatelimit.delete(
                memoryRatelimit.keys().next().value as string,
            )
    }
    const entry = memoryRatelimit.get(key)
    if (!entry || now >= entry.resetAt) {
        memoryRatelimit.set(key, {
            count: 1,
            resetAt: now + RATELIMIT_WINDOW_MS,
        })
        return {
            success: true,
            remaining: RATELIMIT_MAX - 1,
            resetAt: now + RATELIMIT_WINDOW_MS,
        }
    }
    if (entry.count >= RATELIMIT_MAX) {
        return { success: false, remaining: 0, resetAt: entry.resetAt }
    }
    entry.count++
    return {
        success: true,
        remaining: RATELIMIT_MAX - entry.count,
        resetAt: entry.resetAt,
    }
}

async function checkRatelimit(key: string): Promise<RateLimitResult> {
    let binding:
        | { limit: (options: { key: string }) => Promise<{ success: boolean }> }
        | undefined
    try {
        binding = (
            getCloudflareContext().env as unknown as {
                PLACARD_RATELIMIT?: {
                    limit: (options: {
                        key: string
                    }) => Promise<{ success: boolean }>
                }
            }
        ).PLACARD_RATELIMIT
    } catch {
        // `next dev` and vitest do not have a Workers request context.
    }
    if (binding) {
        try {
            const result = await binding.limit({ key })
            return {
                success: result.success,
                resetAt: Date.now() + RATELIMIT_WINDOW_MS,
            }
        } catch {
            // Fail closed if a configured production binding is unavailable.
            return {
                success: false,
                remaining: 0,
                resetAt: Date.now() + RATELIMIT_WINDOW_MS,
            }
        }
    }
    return checkMemoryRatelimit(key)
}

export async function GET(
    req: NextRequest,
    { params }: { params: Promise<{ code: string }> },
) {
    const session = await getSession()
    const ip =
        req.headers.get("cf-connecting-ip") ??
        req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
        "unknown"
    const rl = await checkRatelimit(
        session ? `session:${session.payload.id}` : `ip:${ip}`,
    )
    if (!rl.success) {
        const res = NextResponse.json(
            {
                error: "RateLimited",
                message: PLACARD_RATE_LIMITED,
            },
            {
                status: 429,
                headers: {
                    "Cache-Control": "no-store",
                    "Referrer-Policy": "no-referrer",
                    "X-Robots-Tag": "noindex",
                    "Retry-After": String(
                        Math.max(
                            1,
                            Math.ceil((rl.resetAt - Date.now()) / 1000),
                        ),
                    ),
                    "X-RateLimit-Limit": String(RATELIMIT_MAX),
                    "X-RateLimit-Remaining": "0",
                },
            },
        )
        return res
    }

    const { code: raw } = await params
    let decoded = raw
    try {
        decoded = decodeURIComponent(raw)
    } catch {
        /* keep raw */
    }
    const code = parseArrivalCode(decoded).code
    const go = (path: string) => {
        const res = NextResponse.redirect(new URL(path, req.url), 303)
        res.headers.set("Cache-Control", "no-store")
        res.headers.set("Referrer-Policy", "no-referrer")
        res.headers.set("X-Robots-Tag", "noindex")
        return res
    }
    const path = !session
        ? `/login?${new URLSearchParams({ next: code ? `/t/${code}` : "/judge" })}`
        : session.payload.roles.includes("JUDGE")
          ? "/judge/evaluate"
          : code
            ? `/admin?table=${code}`
            : "/admin"
    const res = go(path)
    if (req.cookies.has(PENDING_SCAN_COOKIE))
        res.cookies.delete({ name: PENDING_SCAN_COOKIE, path: "/" })
    if (req.cookies.has(GRANT_COOKIE))
        res.cookies.delete({ name: GRANT_COOKIE, path: "/judge" })
    // Add rate limit headers to successful responses.
    res.headers.set("X-RateLimit-Limit", String(RATELIMIT_MAX))
    if (rl.remaining != null)
        res.headers.set("X-RateLimit-Remaining", String(rl.remaining))
    if (rl.resetAt)
        res.headers.set(
            "X-RateLimit-Reset",
            String(Math.ceil(rl.resetAt / 1000)),
        )
    return res
}
