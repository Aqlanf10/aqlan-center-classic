/** This identical probe can run on the immutable Studio baseline and its candidate.
 * Each run owns its entire database. A real authenticated request supplies every document.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatMoney, type Currency } from "../../lib/money";
import { harness } from "./_server";
import { openHrJourneyServer } from "./_hr-isolated-server";

const day = "2025-04-14";
const instant = day + "T09:15:00Z";
const amounts = [
  { currency: "YER", invoice: 13570, receipt: 8640, expense: 2310, rate: 1 },
  { currency: "SAR", invoice: 23760, receipt: 12840, expense: 4150, rate: 135 },
  { currency: "USD", invoice: 41500, receipt: 23400, expense: 7250, rate: 520 },
] as const;
let owned: Awaited<ReturnType<typeof openHrJourneyServer>>;
let browser: Browser;
let cookie: string;
let patientId: number;
let partyId: number;
const records: { name: string; path: string; expected: string[] }[] = [];
const normalized = (s: string) => s.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
const digest = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");

beforeAll(async () => {
  const shared = await harness();
  owned = await openHrJourneyServer(shared);
  cookie = shared.sessions.admin.cookie;
  const { db } = owned;
  const id = async (sql: string, params: unknown[]) => Number((await db.query(sql, params)).rows[0].id);
  patientId = await id("INSERT INTO patients(patient_number,full_name) VALUES ($1,$2) RETURNING id", ["PRINT-001", "اختبار طباعة فكّي"]);
  partyId = await id("INSERT INTO parties(name,kind) VALUES ($1,'supplier') RETURNING id", ["مورد طباعة اصطناعي"]);
  const shift = await id(`INSERT INTO cashier_shifts(opened_by,status,opened_at,closed_at,closed_by)
    VALUES ('secadmin','closed',$1,$1,'secadmin') RETURNING id`, [instant]);
  const nativeReceipts: string[] = [];
  const nativeExpenses: string[] = [];
  for (const a of amounts) {
    const toBase = (n: number, c: Currency) => c === "YER" ? n : Math.round(n * a.rate / 100);
    const invoice = await id(`INSERT INTO invoices(invoice_number,patient_id,total_minor,discount_minor,base_currency,created_by,created_at)
      VALUES ($1,$2,$3,0,$4,'secadmin',$5) RETURNING id`, ["PRINT-I-" + a.currency,patientId,a.invoice,a.currency,instant]);
    const receipt = await id(`INSERT INTO payments(receipt_number,patient_id,invoice_id,shift_id,kind,amount_minor,currency,exchange_rate,
      base_amount_minor,base_currency,method,created_by,created_at) VALUES($1,$2,$3,$4,'payment',$5,$6,$7,$8,'YER','cash','secadmin',$9)
      RETURNING id`, ["PRINT-R-" + a.currency,patientId,invoice,shift,a.receipt,a.currency,a.rate,toBase(a.receipt,a.currency),instant]);
    await db.query(`INSERT INTO expenses(voucher_number,category,party_id,payee_text,shift_id,amount_minor,currency,
      exchange_rate,base_amount_minor,base_currency,created_at,created_by)
      VALUES($1,'rent',$2,'مورد طباعة اصطناعي',$3,$4,$5,$6,$7,'YER',$8,'secadmin')`,
      ["PRINT-E-" + a.currency,partyId,shift,a.expense,a.currency,a.rate,toBase(a.expense,a.currency),instant]);
    records.push({name:"invoice-"+a.currency,path:"/print/invoice/"+invoice,expected:[formatMoney(a.invoice,a.currency)]},
      {name:"receipt-"+a.currency,path:"/print/receipt/"+receipt+"?patientId="+patientId,expected:[formatMoney(a.receipt,a.currency)]});
    nativeReceipts.push(formatMoney(a.receipt,a.currency));
    nativeExpenses.push(formatMoney(a.expense,a.currency));
  }
  records.push(
    {name:"patient-statement",path:"/print/statement/"+patientId,expected:amounts.map(a=>formatMoney(a.invoice-a.receipt,a.currency))},
    {name:"party-statement",path:"/print/party/"+partyId,expected:nativeExpenses},
    {name:"collections",path:"/print/report?report=collections&preset=custom&from="+day+"&to="+day+"&currency=all",expected:nativeReceipts},
    {name:"daily-outflow",path:"/print/report?report=daily-outflow&preset=custom&from="+day+"&to="+day+"&currency=all",expected:nativeExpenses},
    {name:"expense-payees",path:"/print/report?report=expense-payees&preset=custom&from="+day+"&to="+day+"&currency=all",expected:nativeExpenses},
  );
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
},240000);
afterAll(async()=>{await browser?.close();await owned?.close();});

it("prints the Studio financial forms in Arabic with each independently seeded native-currency amount", async()=>{
  const context=await browser.newContext({locale:"ar-YE",viewport:{width:1280,height:900},timezoneId:"Asia/Aden"});
  const [name,...value]=cookie.split("=");
  await context.addCookies([{name,value:value.join("="),url:owned.baseUrl}]);
  await context.addInitScript(()=>{window.print=()=>{};});
  const page=await context.newPage();
  const evidence=[];
  const directory=process.env.STUDIO_FINANCIAL_EVIDENCE_DIRECTORY;
  if(directory)await mkdir(directory,{recursive:true});
  try {
    const brand = await context.request.get(owned.baseUrl + "/logo.png");
    expect(brand.status()).toBe(200);
    const logoSha256 = digest(await brand.body());
    // The deployed Studio commit 53c4be7 served these bytes on its production build.
    expect(logoSha256).toBe("3448eba895802b86d5d07e72d79e31cd42fbeccfe98251ef20e16bd540623a56");
    for(const doc of records){
      const response=await page.goto(owned.baseUrl+doc.path);
      expect(response?.status(),doc.name).toBe(200);
      const sheet=page.locator(".sheet").first();
      await sheet.waitFor();
      const printedText=normalized(await sheet.innerText());
      for(const amount of doc.expected)expect(printedText,doc.name+" "+amount).toContain(normalized(amount));
      if(doc.name.startsWith("receipt-")){
        const response=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname==="/api/print-log");
        await page.getByRole("button",{name:"اطبع",exact:true}).click();
        expect((await response).status()).toBe(200);
      }
      await page.evaluate(()=>document.fonts.ready);
      const style=await sheet.evaluate(el=>{
        const s=getComputedStyle(el);
        return {className:el.className,font:s.fontFamily,direction:s.direction,color:s.color,background:s.backgroundColor,
          logo:[...el.querySelectorAll("svg,img")].slice(0,2).map(n=>n.tagName+" "+(n.getAttribute("viewBox")??n.getAttribute("src")??""))};
      });
      expect(style.direction).toBe("rtl");
      expect(style.color).toBe("rgb(0, 0, 0)");
      expect(style.background).toBe("rgb(255, 255, 255)");
      expect(style.font).toContain("Noto Naskh Arabic");
      expect(style.logo).toEqual(Array(doc.name.startsWith("receipt-") ? 1 : 2).fill("IMG /logo.png"));
      const pdf=await page.pdf({format:doc.name.startsWith("receipt-")?"A6":"A4",preferCSSPageSize:true,printBackground:true});
      const text=execFileSync("pdftotext",["-layout","-","-"],{input:pdf,encoding:"utf8"});
      expect(text.trim().length,doc.name+" PDF text").toBeGreaterThan(30);
      const numeric = (s:string)=>s.replace(/[\u0660-\u0669]/g,x=>String(x.charCodeAt(0)-0x660)).replace(/[,\u066c\s]/g,"").replace(/\u066b/g,".");
      for(const amount of doc.expected)expect(numeric(text),doc.name+" PDF amount").toContain(numeric(amount.split(" ")[0]));
      const geometry=execFileSync("pdfinfo",["-"],{input:pdf,encoding:"utf8"}).split("\n").filter(l=>/^Pages:|^Page size:/.test(l)).map(l=>l.replace(/\s+/g," ")).join("; ");
      const pages = Number(/^Pages: (\d+)/.exec(geometry)?.[1]);
      expect(pages, doc.name + " Studio page count").toBe(doc.name === "patient-statement" ? 2 : 1);
      const dimensions = /Page size: ([.\d]+) x ([.\d]+)/.exec(geometry);
      const expectedSize = doc.name.startsWith("receipt-") ? [298, 420]
        : doc.path.includes("/print/report?") ? [842, 595] : [596, 843];
      expect(dimensions, doc.name + " page dimensions").toBeTruthy();
      for (let axis = 0; axis < 2; axis++) {
        expect(Math.abs(Number(dimensions![axis + 1]) - expectedSize[axis])).toBeLessThan(2);
      }
      evidence.push({name:doc.name,nativeAmounts:doc.expected,geometry,style,logoSha256,pdfSha256:digest(pdf),pdfTextSha256:digest(text)});
      if(directory){await writeFile(join(directory,doc.name+".pdf"),pdf);await sheet.screenshot({path:join(directory,doc.name+".png")});}
    }
    if(directory)await writeFile(join(directory,"comparison.json"),JSON.stringify(evidence,null,2)+"\n");
  } finally {await context.close();}
},180000);
