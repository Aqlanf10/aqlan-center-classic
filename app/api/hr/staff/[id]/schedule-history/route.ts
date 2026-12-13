import { canonicalHrStaffHistoryGet, canonicalHrStaffHistoryPost } from '@/lib/canonical-hr-workforce';
import { hrStaffHistoryGet, hrStaffHistoryPost } from '@/lib/hr-temporal-http';
import { requireSession } from '@/lib/session';
export const dynamic = 'force-dynamic';
export const GET = async (request: Request, context: { params: Promise<{ id: string }> }) => (await canonicalHrStaffHistoryGet(request, context, 'schedule')) ?? hrStaffHistoryGet(request, context, 'schedule', await requireSession());
export const POST = async (request: Request, context: { params: Promise<{ id: string }> }) => (await canonicalHrStaffHistoryPost(request, context, 'schedule')) ?? hrStaffHistoryPost(request, context, 'schedule', await requireSession());
