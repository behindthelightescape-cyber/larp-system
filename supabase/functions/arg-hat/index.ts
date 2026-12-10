import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
}

const response = (data: object, status = 200) =>
  new Response(JSON.stringify(data), { status, headers })

async function lineMember(req: Request, channelId: string) {
  const token = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if (!token) return null

  const verify = new URL('https://api.line.me/oauth2/v2.1/verify')
  verify.searchParams.set('access_token', token)
  const result = await fetch(verify, { signal: AbortSignal.timeout(5000) })
  if (result.status >= 500 || result.status === 429) throw new Error('LINE verification unavailable')
  if (!result.ok) return null
  const info = await result.json()
  if (info.client_id !== channelId || !(info.expires_in > 0)) return null

  const profile = await fetch('https://api.line.me/v2/profile', {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  })
  if (profile.status >= 500 || profile.status === 429) throw new Error('LINE profile unavailable')
  if (!profile.ok) return null
  const { userId } = await profile.json()
  return typeof userId === 'string' && /^U[0-9a-f]{32}$/i.test(userId) ? userId : null
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers })
  if (req.method !== 'POST') return response({ status: 'method_not_allowed' }, 405)

  const body = await req.json().catch(() => null)
  const isolated = Deno.env.get('ARG_HAT_ISOLATED_TEST') === 'true'
  if (!body || !['identify', 'status', 'preview', 'claim'].includes(body.action) ||
      (body.action === 'identify' && !isolated)) {
    return response({ status: 'invalid_request' }, 400)
  }

  const channelId = Deno.env.get('ARG_HAT_LINE_CHANNEL_ID')
  const mode = Deno.env.get('ARG_HAT_MODE')
  const dbUrl = Deno.env.get('SUPABASE_URL')
  const sharedTestProject = dbUrl === 'https://zazmhfxmgibautlquqox.supabase.co'
  if (Deno.env.get('ARG_HAT_ENABLED') !== 'true' || !channelId ||
      (mode !== 'closed-test' && mode !== 'live') || (isolated && mode !== 'closed-test') ||
      (sharedTestProject && !isolated)) {
    return response({ status: 'unavailable' }, 503)
  }
  const eventId = mode === 'closed-test' ? 'christmas-arg-2026-test' : 'christmas-arg-2026'
  const testers = (Deno.env.get('ARG_HAT_TEST_MEMBER_IDS') ?? '').split(',').map(id => id.trim())

  try {
    const memberId = await lineMember(req, channelId)
    if (!memberId) return response({ status: 'login_required' }, 401)
    if (body.action === 'identify') return response({ status: 'identified', member_id: memberId })
    if (mode === 'closed-test' && !testers.includes(memberId)) {
      return response({ status: 'test_access_denied' }, 403)
    }
    const db = createClient(dbUrl!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    if (!isolated) {
      const { data: member, error: memberError } =
        await db.from('users').select('id').eq('id', memberId).maybeSingle()
      if (memberError) throw memberError
      if (!member) return response({ status: 'login_required' }, 401)
    }

    const rewardRpc = mode === 'live' ? 'arg_hat_reward_with_gift'
      : isolated ? 'arg_hat_isolated_test_reward' : 'arg_hat_reward'
    const args = { p_event_id: eventId, p_member_id: memberId }
    const { data: state, error: stateError } = await db.rpc(rewardRpc, args)
    if (stateError) throw stateError
    if (body.action === 'status' || state.status === 'claimed') return response(state)

    if (mode === 'live') {
      if (!['A', 'B', 'C'].includes(body.option)) return response({ status: 'invalid_option' }, 400)
      if (body.action === 'claim' && body.confirmed_option !== body.option) {
        return response({ status: 'option_changed' }, 409)
      }
      // 沿用既有交易介面。正式流程以經驗證的會員 ID 作為唯一的內部發放識別。
      const { data, error } = await db.rpc(rewardRpc, {
        ...args,
        p_completion_id: `member:${memberId}`,
        p_option_code: body.option,
        p_claim: body.action === 'claim',
      })
      if (error) throw error
      return response(data)
    }

    if (typeof body.ticket !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(body.ticket)) {
      return response({ status: 'invalid_ticket' }, 400)
    }

    const verifyUrl = Deno.env.get('ARG_HAT_WP_VERIFY_URL')
    const verifyKey = Deno.env.get('ARG_HAT_WP_VERIFY_SECRET')
    if (!verifyUrl || !verifyKey) return response({ status: 'unavailable' }, 503)
    const verified = await fetch(verifyUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verifyKey}` },
      body: JSON.stringify({ event_id: eventId, ticket: body.ticket }),
    })
    if ([404, 410].includes(verified.status)) return response({ status: 'invalid_ticket' }, 400)
    if (!verified.ok) throw new Error('WordPress verification unavailable')
    const proof = await verified.json()
    if (proof.event_id !== eventId || !['A', 'B', 'C'].includes(proof.option) ||
      typeof proof.completion_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(proof.completion_id) ||
      !(Date.parse(proof.expires_at) > Date.now())) {
      return response({ status: 'invalid_ticket' }, 400)
    }

    // 確認畫面與實際發放必須對應同一個已驗證的選項。
    if (body.action === 'claim' && body.confirmed_option !== proof.option) {
      return response({ status: 'option_changed' }, 409)
    }
    const { data, error } = await db.rpc(rewardRpc, {
      ...args,
      p_completion_id: proof.completion_id,
      p_option_code: proof.option,
      p_claim: body.action === 'claim',
    })
    if (error) throw error
    return response(data)
  } catch {
    return response({ status: 'retry' }, 503)
  }
})
