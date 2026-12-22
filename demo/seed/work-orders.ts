// Work orders in every state a bookkeeper meets: finished and billed, charged to a tenant, overdue, booked, waiting for
// approval, new and cancelled, plus two maintenance schedules. Finished work has a vendor bill with the same number.
import { addDays, dateIn, dollars, type Company, type Lease, type SeedContext, type SeedModule } from './context'

type Order = { title: string; description: string; category: string; urgency: string }
const nine = (date: string, hours = 0) => new Date(Date.parse(`${date}T15:00:00Z`) + hours * 3_600_000).toISOString()

async function open(ctx: SeedContext, date: string, c: Company, lease: Lease | null, o: Order): Promise<string> {
  const { data } = await ctx.at(date, () => ctx.api<{ data: { id: string } }>('POST', '/api/work-orders', {
    request_id: crypto.randomUUID(), property_id: c.propertyId, unit_id: lease?.unitId ?? null, lease_id: lease?.id ?? null, share_with_tenant: lease !== null, ...o,
  }))
  return data.id
}
async function change(ctx: SeedContext, date: string, id: string, patch: Record<string, unknown>, action: 'update' | 'approve' = 'update'): Promise<void> {
  await ctx.at(date, async () => {
    const { data } = await ctx.api<{ data: { work_order: { version: number } } }>('GET', `/api/work-orders/${id}`)
    await ctx.api('POST', `/api/work-orders/${id}/${action}`, { version: data.work_order.version, ...patch })
  })
}
/** The vendor's cost on the work order, and the bill for it (linked; not shared when one tenant pays for the work), paid three weeks later when that is still last month. */
async function cost(ctx: SeedContext, date: string, id: string, c: Company, vendor: string, number: string, cents: number, text: string, recoverable = true): Promise<void> {
  const { data } = await ctx.at(date, () => ctx.api<{ data: { id: string } }>('POST', `/api/work-orders/${id}/costs`, { request_id: crypto.randomUUID(), vendor_id: ctx.vendors[vendor], cost_date: date, amount: dollars(cents), invoice_number: number, description: text }))
  const bill = await ctx.bill(c, { vendor, number, date, due: addDays(date, 30), cents, account: '5200', text, category: 'maintenance', box: 'nec', recoverable })
  await ctx.at(date, () => ctx.api('POST', `/api/work-orders/${id}/costs/${data.id}/bill`, { bill_id: bill }))
  const paidOn = addDays(date, 21)
  if (paidOn <= dateIn(ctx.months[11], 31)) await ctx.payBill(c, vendor, paidOn, bill, cents)
}

export const workOrders: SeedModule = {
  name: 'work orders',
  async run(ctx) {
    const [maple, copper, heron] = ctx.companies
    const lease = (key: string) => ctx.leases.find((l) => l.key === key)!
    const m = (i: number, day: number) => dateIn(ctx.months[i], day)
    const ago = (days: number) => addDays(ctx.today, -days)
    const vendor = (name: string) => ({ vendor_id: ctx.vendors[name] })

    await ctx.at(m(0, 2), () => ctx.api('PUT', '/api/work-orders/settings', {
      approval_limit: '1500.00', emergency_respond_hours: 1, emergency_complete_hours: 24, urgent_respond_hours: 8, urgent_complete_hours: 72,
      routine_respond_hours: 48, routine_complete_hours: 336, low_respond_hours: 120, low_complete_hours: 720,
    }))

    // Finished; the owner paid.
    const leak = await open(ctx, m(8, 6), maple, lease('gears'), { title: 'Leak under the sink', description: 'Water under the sink in the break room.', category: 'plumbing', urgency: 'urgent' })
    await change(ctx, m(8, 6), leak, { status: 'assigned', ...vendor('Placeholder Plumbing'), estimate: '400.00' })
    await change(ctx, m(8, 7), leak, { status: 'done', payer: 'landlord', payer_reason: 'Building plumbing', note: 'Replaced the trap and supply line.', note_visible_to_tenant: true })
    await cost(ctx, m(8, 8), leak, maple, 'Placeholder Plumbing', 'PP-5310', 385_00, 'Repair leak, suite C')
    await change(ctx, m(8, 9), leak, { status: 'closed' })

    // Finished; the tenant did the damage and was charged. Not paid yet.
    const door = await open(ctx, m(10, 13), maple, lease('widgets'), { title: 'Dock door hit by a forklift', description: 'Bottom panel bent; the door sticks half way.', category: 'doors_docks', urgency: 'routine' })
    await change(ctx, m(10, 14), door, { status: 'assigned', assignee: 'Site handyman (sample)', estimate: '700.00' })
    await change(ctx, m(10, 21), door, { status: 'done', payer: 'tenant', payer_reason: 'Damage by the tenant', note: 'Panel replaced.' })
    await cost(ctx, m(10, 22), door, maple, 'Placeholder Plumbing', 'PP-5402', 640_00, 'Replace dock door panel, suite A', false)
    await ctx.at(m(11, 3), () => ctx.api('POST', `/api/work-orders/${door}/charge`, { attempt: 1, lease_id: lease('widgets').id, amount: '640.00', due_date: m(11, 18), description: 'Dock door repair' }))

    // Past its promised date.
    const heat = await open(ctx, ago(9), copper, lease('tiles'), { title: 'Heater not running', description: 'Unit heater in the warehouse does not start.', category: 'hvac', urgency: 'urgent' })
    await change(ctx, ago(9), heat, { status: 'assigned', ...vendor('Example Heating and Air'), estimate: '950.00' })
    await change(ctx, ago(7), heat, { status: 'in_progress', note: 'Waiting for an ignition part.' })

    // Booked for later this week.
    const drain = await open(ctx, ago(3), heron, lease('kites'), { title: 'Floor drain is slow', description: 'Floor drain by the overhead door backs up after rain.', category: 'plumbing', urgency: 'routine' })
    await change(ctx, ago(3), drain, { status: 'assigned', ...vendor('Placeholder Plumbing'), estimate: '275.00' })
    await change(ctx, ago(2), drain, { status: 'scheduled', scheduled_start: nine(addDays(ctx.today, 3)), scheduled_end: nine(addDays(ctx.today, 3), 2) })

    // Above the approval limit: nothing is ordered until the visitor approves it.
    const lights = await open(ctx, ago(4), copper, null, { title: 'Replace parking lot lights', description: 'Three of eight pole lights are out.', category: 'electrical', urgency: 'routine' })
    await change(ctx, ago(3), lights, { status: 'triaged', estimate: '2850.00', note: 'Quote received by phone.' })

    await open(ctx, ago(1), maple, lease('lantern'), { title: 'Key does not turn', description: 'The rear door key sticks in the lock.', category: 'doors_docks', urgency: 'routine' })
    const smell = await open(ctx, m(9, 17), heron, lease('canoes'), { title: 'Smell near the dumpster', description: 'Strong smell by the shared dumpster.', category: 'cleaning', urgency: 'low' })
    await change(ctx, m(9, 18), smell, { status: 'cancelled', note: 'Hauler had missed a pickup; it came the next day.' })

    // Planned maintenance: one schedule has run twice, the other has a visit due that the visitor can create.
    await ctx.at(m(5, 10), () => ctx.api('POST', '/api/work-orders/schedules', {
      request_id: crypto.randomUUID(), property_id: maple.propertyId, every_n: 3, every_unit: 'month', first_due_on: m(6, 15), title: 'Fire extinguisher check', description: 'Check tags and pressure in the common areas.',
      category: 'life_safety', urgency: 'routine', lead_days: 7,
    }))
    for (const i of [6, 9]) {
      const { data } = await ctx.at(m(i, 14), async () => {
        const plan = await ctx.api<{ data: { plan_hash: string } }>('POST', '/api/work-orders/schedules/run', {})
        await ctx.api('POST', '/api/work-orders/schedules/run', { apply: true, expected_plan_hash: plan.data.plan_hash })
        return ctx.api<{ data: { id: string; title: string; status: string }[] }>('GET', '/api/work-orders')
      })
      const visit = data.find((w) => w.title === 'Fire extinguisher check' && w.status === 'new')!
      await change(ctx, m(i, 14), visit.id, { status: 'assigned', assignee: 'Site handyman (sample)' })
      await change(ctx, m(i, 15), visit.id, { status: 'done', note: 'All in date.', payer: 'landlord' })
      await change(ctx, m(i, 16), visit.id, { status: 'closed' })
    }
    await ctx.api('POST', '/api/work-orders/schedules', {
      request_id: crypto.randomUUID(), property_id: copper.propertyId, every_n: 6, every_unit: 'month', first_due_on: addDays(ctx.today, 5), title: 'Change furnace filters', description: 'All four suites.',
      category: 'hvac', urgency: 'routine', lead_days: 14, estimate: '320.00', ...vendor('Example Heating and Air'),
    })
  },
}
