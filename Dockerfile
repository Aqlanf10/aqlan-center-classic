# صورة النشر — أداة بناء مثبتة ومراحل معزولة، لا يخرج منها إلا ما يلزم التشغيل.
#
# عقد Node (TD-02): الصورة 22 هنا هي نفسها في CI (setup-node) وفي package.json engines
# و‎`.nvmrc`‏ — يفحص تطابقها الأربعة آليًا __tests__/environment-parity.test.ts.
#
# لماذا Dockerfile لا كاشف المنصة التلقائي: الكاشف يخمّن إصدار Node وأمر البناء
# ويتغيّر تخمينه بترقية المنصة. وبناءٌ يتغيّر وحده تحت عيادة تعمل ليس بناءً — هذا
# الملف يجعل الصورة نفسها تخرج اليوم وبعد سنة، وعلى جهازي كما على المنصة.

# ── الاعتماديات ──────────────────────────────────────────────────────────────
FROM node:22-alpine AS deps
RUN npm install -g npm@11.21.1
WORKDIR /app
# `npm ci` لا `npm install`: يبني من القفل حرفيًا، فلا تتسلّل ترقية صامتة إلى نشرة
# إنتاج بين ليلة وضحاها.
COPY package.json package-lock.json ./
# Exact dev-only local security artifact; source/proof fixtures are not copied
# into this install layer and the runner stage remains standalone-only.
COPY vendor/braces-3.0.3-local.tgz ./vendor/braces-3.0.3-local.tgz
RUN npm ci

# ── البناء ───────────────────────────────────────────────────────────────────
FROM node:22-alpine AS builder
RUN npm install -g npm@11.21.1
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build
RUN npm run build:preflight
RUN node scripts/verify-braces-runtime.mjs
RUN node scripts/dependency-security/verify-lint-tooling-runtime.mjs

# ── التشغيل ──────────────────────────────────────────────────────────────────
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# مستخدم غير جذر: ثغرةٌ في التطبيق تصل إلى ما يصل إليه المستخدم الذي يشغّله، فلا
# يُشغَّل بصلاحية الجذر ما يستقبل طلبات من الإنترنت.
RUN addgroup -g 1001 -S nodejs && adduser -S nextjs -u 1001

# `su-exec` يسقط صلاحية الجذر بعد تهيئة القرص — انظر docker-entrypoint.sh.
RUN apk add --no-cache su-exec

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
# Explicitly packaged read-only operator command; never part of server startup.
COPY --from=builder --chown=nextjs:nodejs /app/.preflight ./preflight
COPY --chown=root:root lib/restore/selection.mjs /app/lib/restore/selection.mjs
COPY --chown=root:root scripts/start-classic-recovery.mjs /app/scripts/start-classic-recovery.mjs
COPY --chown=root:root docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# لا `USER nextjs` هنا: المدخل يبدأ بالجذر ليُملّك القرص، ثم يستبدل نفسه بعملية
# تعمل باسم nextjs. فالخادم الذي يستقبل الطلبات غير جذرٍ كما كان.
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.js"]
