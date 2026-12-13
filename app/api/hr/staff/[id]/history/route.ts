import { canonicalHrStaffHistoryGet, canonicalHrStaffHistoryPost } from '@/lib/canonical-hr-workforce';
import { hrStaffHistoryGet, hrStaffHistoryPost } from '@/lib/hr-temporal-http';
import { requireSession } from '@/lib/session';
export const dynamic = 'force-dynamic';
export const GET = async (request: Request, context: { params: Promise<{ id: string }> }) => (await canonicalHrStaffHistoryGet(request, context, 'employment')) ?? hrStaffHistoryGet(request, context, 'employment', await requireSession());
export const POST = async (request: Request, context: { params: Promise<{ id: string }> }) => (await canonicalHrStaffHistoryPost(request, context, 'employment')) ?? hrStaffHistoryPost(request, context, 'employment', await requireSession());
