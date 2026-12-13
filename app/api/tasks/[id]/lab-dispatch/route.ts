import { canonicalHrRoute, CanonicalHrRefusal } from "@/lib/canonical-hr-http";
import { changeTaskDispatch, listTaskDispatches } from "@/lib/lab-task-dispatch";

export const dynamic = "force-dynamic";
type Context = {params:Promise<{id:string}>};
function id(value: unknown) {
  const n = typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n<=0 || n>2147483647) throw new CanonicalHrRefusal("invalid_id",400,"المعرّف غير صالح.");
  return n;
}
const denied = () => Response.json({message:"يلزم حساب موظف موحّد."},{status:403,headers:{"Cache-Control":"no-store"}});
export async function GET(_request:Request, {params}:Context) {
  const task = await params;
  return await canonicalHrRoute(null,async session=>({orders:await listTaskDispatches(session,id(task.id))}),"تعذر تحميل إرساليات المهمة.") ?? denied();
}
export async function PATCH(request:Request, {params}:Context) {
  const task = await params;
  return await canonicalHrRoute(request,async (session,body)=>{
    if (typeof body.enabled !== "boolean") throw new CanonicalHrRefusal("invalid_grant",400,"حدد المنح أو السحب.");
    return changeTaskDispatch(session,id(task.id),id(body.orderId),id(body.staffId),body.enabled);
  },"تعذر تغيير إذن الطباعة.") ?? denied();
}
