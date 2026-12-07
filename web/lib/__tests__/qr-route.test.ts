/** Legacy table links are read-only for both judging and staff presence. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import type { SessionPayload } from "../api/types"
import { MOCK_USERS } from "../auth/session"
import { GRANT_COOKIE, PENDING_SCAN_COOKIE } from "../auth/grant"

const server = vi.hoisted(() => ({
    session: null as { token: string; payload: SessionPayload } | null,
    getApi: vi.fn(),
}))
vi.mock("@/lib/api/server", () => ({
    getSession: async () => server.session,
    getApi: server.getApi,
}))

import { GET } from "../../app/t/[code]/route"

const K = "abcdEFGH_-123456abcdEFGH_-123456abcdEFGH_-1"
const scan = async (
    code: string,
    query = "",
    cookies: Record<string, string> = {},
) => {
    const res = await GET(
        new NextRequest(`http://localhost:3107/t/${code}${query}`, {
            headers: {
                cookie: Object.entries(cookies)
                    .map(([n, v]) => `${n}=${v}`)
                    .join("; "),
            },
        }),
        { params: Promise.resolve({ code }) },
    )
    return {
        status: res.status,
        location: res.headers
            .get("location")!
            .replace("http://localhost:3107", ""),
        cache: res.headers.get("cache-control"),
        referrer: res.headers.get("referrer-policy"),
        grant: res.cookies.get(GRANT_COOKIE),
        pending: res.cookies.get(PENDING_SCAN_COOKIE),
    }
}
const as = (payload: SessionPayload) => ({ token: "t", payload })

beforeEach(() => {
    vi.stubEnv("GAVIL_MOCK", "1")
    server.session = null
    server.getApi.mockReset()
})
afterEach(() => vi.unstubAllEnvs())

describe("GET /t/<CODE> (placard QR)", () => {
    it("judges continue to their evaluation without grants, persisted scans, or an API call", async () => {
        server.session = as(MOCK_USERS.judge)
        for (const [code, query] of [
            ["A12", `?k=${K}`],
            ["A12", ""],
            ["hello", ""],
        ]) {
            const response = await scan(code, query)
            expect(response).toMatchObject({
                status: 303,
                location: "/judge/evaluate",
                cache: "no-store",
                referrer: "no-referrer",
            })
            expect(response.grant).toBeUndefined()
            expect(response.pending).toBeUndefined()
        }
        expect(server.getApi).not.toHaveBeenCalled()
    })

    it("keeps the sign-in boundary and discards old scan cookies instead of carrying proof", async () => {
        const out = await scan("A14", `?k=${K}`)
        expect(out.location).toBe("/login?next=%2Ft%2FA14")
        expect(out.pending).toBeUndefined()

        server.session = as(MOCK_USERS.judge)
        const back = await scan("A14", "", {
            [PENDING_SCAN_COOKIE]: "old-pending",
            [GRANT_COOKIE]: "old-grant",
        })
        expect(back.location).toBe("/judge/evaluate")
        expect(back.pending?.value).toBe("")
        expect(back.grant?.value).toBe("")
        expect(server.getApi).not.toHaveBeenCalled()
    })

    it("staff are directed to the confirmation page without changing presence", async () => {
        server.session = as(MOCK_USERS.staff)
        const result = await scan("B12", `?k=${K}`)
        expect(result.location).toBe("/admin?table=B12")
        expect(result.grant).toBeUndefined()
        expect(server.getApi).not.toHaveBeenCalled()
    })
})
