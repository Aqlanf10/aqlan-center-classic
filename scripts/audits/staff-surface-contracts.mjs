// Reviewed presentation surfaces. A page shell never grants access to the APIs it calls.
const pageRows = `
/|staff dashboard|current staff dashboard and scoped work
/account|self|account and credential settings
/appointments|appointment scope|bookings, schedules and providers
/book|public|booking request form
/ceph/[id]|patient imaging|analysis measurements and image
/ceph/compare|patient imaging|two analyses of a patient
/checkin|public / portal|arrival screen and portal confirmation
/display|public|anonymized waiting-room display
/executive|protected owner or granted operational or financial reports|leadership tabs project authorized operational indicators and per-currency balances for financial readers
/finance|financial reports|financial dashboard
/finance/accounting|accounting|journal and ledger
/finance/commissions|clinic or own clinician|commission statements
/finance/debts|financial ledger|outstanding patient balances
/finance/expense-categories|financial management|expense category catalogue
/finance/fx|financial management|currency rates and revaluation
/finance/insurance|insurance desk|claims and settlement
/finance/insurance/settings|insurance configuration|insurers and coverage terms
/finance/lab-accounting|laboratory accounting|laboratory obligations
/finance/opening|patient financial scope|opening balances
/finance/parties|party finance|financial parties
/finance/parties/[id]|party finance|single party account
/finance/plans|patient finance|financial agreements
/finance/reconciliation|financial reviewer|reconciliation evidence
/finance/reports|financial reports|aggregate and drilldown reports
/finance/services|service catalogue|services and prices
/finance/settings/lab-accounting|laboratory finance settings|cost policy
/hr|HR operation and assigned staff scope|staff, schedules and authorized payroll panels
/inventory|inventory grants|stock and authorized valuations
/inventory/custody|custody assignment|custody lots and settlement
/inventory/procurement|procurement grants|purchase requests and orders
/inventory/procurement/operations|supplier and stock grants|purchase receipts, invoices, payments and returns
/inventory/procurement/review|procurement reviewer|approval queue
/inventory/procurement/setup|inventory management|locations, units and policies
/inventory/review|inventory reviewer|reconciliation and review
/lab|lab order / patient scope|lab orders and separately authorized costs
/login|staff entry|login form
/messages|current session and conversation|messages and media
/my-work|current assignee|assigned tasks and granted dispatches
/ortho|patient clinical scope|orthodontic cases
/patients|patient scope|patient list and search
/patients/[id]|patient scope plus per-panel grants|patient dossier and authorized finance/clinical sections
/portal|portal patient|signed patient's appointments, messages, statement and intake
/recall|patient scheduling|recall list
/report|report-specific authorization|selected report
/reports/daily-clinic|daily clinic report authorization|daily operations and financial breakdown
/reports|report-specific authorization|report menu and data from authorized endpoints
/requests|booking desk|incoming appointment requests
/settings|per settings category|settings menu and allowed categories
/settings/ai|AI administration held|existing provider configuration
/settings/appointment-services|scheduling configuration|appointment service catalogue
/settings/audit|audit reviewer|audit records
/settings/backup|backup administration|backup controls and status
/settings/export|export administration|controlled export options
/settings/finance-expenses|expense configuration|expense settings
/settings/history|change reviewer|change history
/settings/import|import administration|historical import preview and commands
/settings/lab-pricing|lab pricing authorization|laboratory tariff
/settings/lab-services|lab configuration|laboratory services
/settings/laboratories|lab management|laboratory directory
/settings/laboratories/services|lab management|provider service assignments
/settings/material-rates|inventory cost configuration|material cost rates
/settings/messaging|messaging configuration|outbound messaging settings
/settings/ortho-privacy|privacy configuration|orthodontic photo policy
/settings/owner-setup|operator-approved owner binding|owner binding status and one-time activation form
/settings/patient-numbering|protected owner|number series and start
/settings/plan-templates|clinical configuration|treatment plan templates
/settings/readiness|protected configuration|readiness diagnostics
/settings/reset|protected reset|reset controls and holds
/settings/service-materials|service cost configuration|service material allocations
/settings/users|staff administration|accounts and allowed account actions
/setup|first administrator bootstrap|initial setup form
/staff-access|canonical staff access editor|account grants, scopes and protected owner controls
/visits|clinical visit scope|visit queue and histories
/visits/[id]|single visit and patient|visit workflow
/visits/[id]/clinical|single visit and patient|clinical record
/waiting-list|appointment scope|waiting list
/print/card/[id]|appointment patient access|appointment card
/print/ceph-compare|both analyses and imaging access|paired cephalometric measurements
/print/ceph/[id]|analysis patient and imaging access|cephalometric report
/print/commission-statement/[id]|commission statement authorization|clinician commission detail
/print/consent/[id]|patient and subtype access|consent form
/print/dossier/[id]|patient access and financial field permission|patient dossier
/print/family-statement/[id]|family statement authorization|family financial statement
/print/hr/contracts/[id]|staff management|employment contract
/print/hr/payroll/[id]|staff management|payroll statement
/print/hr/staff|staff management|staff roster
/print/hr/tasks|task permissions and assignee or team|task list
/print/invoice/[id]|money-view role; invoice ID|invoice and amounts
/print/lab/[id]|task grant and order assignment or clinical patient access|filtered laboratory dispatch
/print/party/[id]|money-view role; party ID|party ledger
/print/patient-card/[id]|patient access|file number and patient card
/print/plan/[id]|money handling; plan ID|treatment plan
/print/post-op/[id]|patient access|postoperative instructions
/print/prescription/[id]|administrator or doctor and patient access|prescription
/print/radiology/[id]|legacy administrator or doctor with access to the order patient|patient name and file number, requested study, radiology center, issue date and prescribing doctor snapshot
/print/receipt/[id]|payments.view and print-own or print-all in patient scope, or protected owner; legacy explicit receipt grant; reception limited to own receipts|receipt amount, currency and provenance
/print/referral/[id]|administrator or doctor and patient access|referral document
/print/report|report-specific role and finance access|selected report fields
/print/shift/[id]|money-view role excluding reception|shift closing totals
/print/statement/[id]|money-view and patient ledger permission|patient statement
/print/voucher/[id]|money-view role; voucher ID|expense voucher
/print/walkout/[id]|session and canSeeWalkout for the visit patient|visit summary
`;
export const pageContracts = new Map(pageRows.trim().split('\n').map(row => {
  const [route, scope, data] = row.split('|');
  return [route, { scope, data }];
}));
export const manifests = new Set(['/manifest.webmanifest', '/display-app.webmanifest']);
// Scopes and projections below describe the implemented handlers in app/api.
export const ownerData = {
  'GET /api/backup': 'backup export of supported business tables',
  'GET /api/backup/documents': 'stored document files and archive metadata',
  'GET /api/backup/full': 'full backup archive including documents and business records',
  'GET /api/export': 'requested business dataset in export format',
  'GET /api/owner/hr-trash': 'protected owner 30-day HR soft-trash ledger, restoration window status and eligible draft candidates',
  'POST /api/owner/hr-trash': 'protected owner HR trash impact preview, 30-day soft-trash move or exact-ID restoration without auto-purge',
  'GET /api/owner/trash': 'cross-module protected owner 30-day soft-trash ledger, policy catalog, restoration window status and live candidates',
  'POST /api/owner/trash': 'cross-module protected owner live impact preview, stale-preview and idempotency checked 30-day soft-trash move or conflict-checked exact-ID restoration',
  'GET /api/owner/self-clinician-binding': 'protected owner clinician party and single HR profile binding status and CAS revision',
  'POST /api/owner/self-clinician-binding': 'atomic protected owner self-clinician and HR profile binding by explicit ID without default commission or privilege mutation',
  'GET /api/settings/messaging': 'messaging provider configuration and masked credential state',
  'GET /api/settings/owner-setup': 'owner binding status, non-secret environment label and active challenge state',
  'POST /api/settings/owner-setup': 'atomic single-use owner binding confirmation without secrets',
  'GET /api/settings/patient-numbering/handoff': 'read-only writer hold diagnosis, database high-water marks and Studio witness readiness',
  'POST /api/settings/patient-numbering/handoff': 'audited Studio numbering handoff confirmation or blocking safeguard',
  'PUT /api/settings/messaging': 'channel configuration update result',
  'POST /api/settings/messaging/test': 'test delivery result for the selected channel',
  'GET /api/settings/reset': 'reset eligibility and inventory of affected records',
  'POST /api/settings/reset': 'reset operation result or blocking safeguard',
};
const portalData = {
  'POST /api/checkin': 'waiting ticket for the signed-in patient',
  'GET /api/portal/appointments': 'today and appointments',
  'POST /api/portal/appointments/confirm': 'confirmation time for the selected appointment',
  'GET /api/portal/intake': 'latest intake questionnaire',
  'POST /api/portal/intake': 'submitted intake questionnaire result',
  'GET /api/portal/me': 'patient number and full name',
  'GET /api/portal/messages': 'conversation messages and attachment metadata',
  'POST /api/portal/messages': 'created message',
  'PATCH /api/portal/messages': 'updated message after authorship checks',
  'DELETE /api/portal/messages': 'removed message state after authorship checks',
  'GET /api/portal/statement': 'patient invoices, payments and balances by currency',
};
const publicData = {
  '/api/book': ['request validation and booking limits', 'submitted booking request', 'receipt acknowledgement'],
  '/api/branding/login-photo': ['public branding handler', 'configured login photo', 'image bytes'],
  '/api/checkin': ['public aggregate; portal authentication for visit or phone lookup', 'waiting room aggregate or signed-in patient', 'waiting count and estimate; own ticket or matched patient details'],
  '/api/display': ['public waiting-room projection', 'display settings and current calls', 'single masked current call, public announcements and voice preferences'],
  '/api/health': ['public readiness probe', 'application availability', 'ready boolean'],
  '/api/ping': ['public liveness probe', 'application availability', 'ok boolean'],
  '/api/portal/login': ['rate-limited matching of phone and patient number', 'matched patient', 'portal cookie, patient number and name'],
  '/api/portal/logout': ['portal cookie removal', 'requesting browser', 'acknowledgement'],
};
export function externalContract(route, method, access) {
  const key = method + ' ' + route;
  if (route==='/api/patients/[id]/radiology' && Array.isArray(access) && ['GET','POST'].includes(method)) {
    const guard = 'legacy administrator or doctor, active account, and canAccessPatient';
    return {
      guard: method==='POST' ? guard + '; linked issuing clinician required' : guard,
      scope: 'selected patient; canonical staff envelopes are not admitted',
      data: method==='POST' ? 'issued radiology order or idempotent replay' : 'patient radiology orders, issuance eligibility, and issuing account scope when eligible',
    };
  }
  if (manifests.has(route)) return {guard:'public proxy exemption; manifest GET',scope:'public branding',data:'installation metadata, name, icons and start URL'};
  if (access==='shared-media') return {guard:'staff session with conversation visibility or signed patient portal session',scope:'authorized message attachment and conversation',data:route.includes('/voice/')?'voice attachment bytes':'file attachment bytes'};
  if (access==='canonical') {
    const account = route.endsWith('/account'), directory = route==='/api/staff-access';
    const guard = directory || account ? 'canonical staff.view' : 'canonical staff.permissions.edit';
    return {guard: guard + (account && method==='PATCH' ? ' and each changed field’s administrative capability' : ''),scope:directory?'authorized staff directory':'selected staff account; owner protected',data:directory?'paginated staff directory':account?'account display, role, status, clinician link and permitted changes':'staff grants, record scopes and editor decisions'};
  }
  if (access==='portal' && portalData[key]) return {guard:'verified portal session in handler',scope:'current portal patient',data:portalData[key]};
  if (access==='webhook') {
    const sms = route.endsWith('/sms'), challenge = !sms && method==='GET';
    return {guard:sms?'configured SMS receiver key':challenge?'WhatsApp verification token':'WhatsApp signature over raw request',scope:challenge?'configured provider subscription':'bound messaging channel',data:challenge?'subscription challenge':'incoming provider message or status acknowledgement'};
  }
  if (access==='internal' && route==='/api/internal/trial-balance/run') return {guard:'dedicated scheduler bearer credential',scope:'scheduled trial balance',data:'per-currency check status and run summary'};
  if (access==='internal') return {guard:'dedicated scheduler bearer credential',scope:route.includes('/backup/')?'configured backup job':'configured reminder job',data:route.includes('/backup/')?'backup run result':'reminder delivery counts and run result'};
  if (access==='public' && publicData[route]) {
    const [guard, scope, data] = publicData[route];
    return {guard, scope, data};
  }
  return null;
}
