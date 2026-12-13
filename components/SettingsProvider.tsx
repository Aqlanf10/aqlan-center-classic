"use client";

import { createContext, useContext } from "react";
import { SETTING_DEFAULTS, chairCount, type SettingsMap } from "@/lib/settings";
import { clinicDateString } from "@/lib/schedule";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

/**
 * الإعدادات في متناول كل صفحة بلا طلب شبكة.
 *
 * التخطيط الجذري يقرأها على الخادم مرة ويمرّرها هنا، فتصل الصفحات جاهزة مع أول
 * رسم. البديل — أن تطلبها كل صفحة بنفسها — كان يعني وميض «مركز…» ثم الاسم الحقيقي
 * على كل شاشة، وعدد كراسٍ خاطئًا في أول ثانية من عمر اللوحة.
 */
const SettingsContext = createContext<Partial<SettingsMap>>({});
const ClinicTodayContext = createContext<string | null>(null);

export function SettingsProvider({ value, serverToday, children }: {
  value: Partial<SettingsMap>;
  serverToday?: string;
  children: React.ReactNode;
}) {
  return (
    <SettingsContext.Provider value={value}>
      <ClinicTodayContext.Provider value={serverToday ?? null}>
        {children}
      </ClinicTodayContext.Provider>
    </SettingsContext.Provider>
  );
}

function readContextSafe<T>(ctx: React.Context<T>, reader: (c: React.Context<T>) => T): T | null {
  try {
    return reader(ctx);
  } catch {
    return null;
  }
}

export function useClinicToday(): string {
  const fromServer = readContextSafe(ClinicTodayContext, useContext);
  return fromServer ?? clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
}

export function useSettings(): Partial<SettingsMap> {
  return useContext(SettingsContext);
}

export function useSetting(key: keyof SettingsMap): string {
  const settings = useContext(SettingsContext);
  return settings[key] ?? SETTING_DEFAULTS[key];
}

export function useClinicName(): string {
  return useSetting("clinic.name");
}

/**
 * إعدادٌ رقميّ — والفاسد يعود إلى افتراضيّه لا إلى صفر.
 *
 * القيمة نصٌّ في الجدول، وقيمةٌ فاسدة تصل الشاشة رقمًا `NaN` فتُلوّن كل صفٍّ أحمر
 * أو لا تُلوّن شيئًا. الردّ إلى الافتراضي يُبقي الشاشة صادقة حتى مع إعدادٍ معطوب.
 */
export function useNumberSetting(key: keyof SettingsMap): number {
  const raw = useSetting(key);
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number(SETTING_DEFAULTS[key]);
}

export function useChairCount(): number {
  const settings = useContext(SettingsContext);
  return chairCount({ ...SETTING_DEFAULTS, ...settings } as SettingsMap);
}
