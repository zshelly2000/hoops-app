export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { requireUniverse } from '@/lib/universe'
import type { Player } from '@/lib/types'

const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' }

export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  const gate = await requireUniverse()
  if (!gate.ctx) return gate.error

  const { data, error } = await supabase
    .from('players')
    .select('*')
    .eq('universe_id', gate.ctx.universeId)
    .eq('id', params.id)
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 404, headers: NO_CACHE })
  }

  return NextResponse.json(data as unknown as Player, { headers: NO_CACHE })
}

export async function PATCH(request: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  const gate = await requireUniverse()
  if (!gate.ctx) return gate.error

  const body = await request.json() as Partial<{ name: string; nickname: string | null; is_active: boolean; notes: string }>

  const { data, error } = await supabaseAdmin
    .from('players')
    .update(body)
    .eq('universe_id', gate.ctx.universeId)
    .eq('id', params.id)
    .select()
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500, headers: NO_CACHE })
  }

  return NextResponse.json(data as unknown as Player, { headers: NO_CACHE })
}
