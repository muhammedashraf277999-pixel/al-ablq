import { Link } from 'react-router-dom';
import { get } from '../api';
import { useI18n } from '../i18n';
import { Skeleton, money, useLoad } from '../ui';
import { AuthLayout } from './auth';
import { LegalBody, PlansTable, useLegal } from './legalview';

const TXT = {
  ar: {
    pricing: 'الأسعار', months: 'أشهر', year: 'سنة', users: 'مستخدماً', back: 'رجوع', note: 'لا توجد تجربة مجانية. يتم تفعيل الاشتراك بعد الدفع بواسطة فريقنا، ويرتبط بشركتك فقط ولا يمكن نقله.',
    terms: 'شروط الاستخدام', privacy: 'سياسة الخصوصية', draft: 'مسودة تحتاج مراجعة قانونية قبل الاعتماد.',
    termsBody: ['الاشتراك للشركة المسجّلة فقط ولا يجوز مشاركته أو إعادة بيعه.', 'عند انتهاء الاشتراك يتحول النظام للقراءة فقط 7 أيام ثم يُقفل حتى التجديد، وبياناتك تبقى محفوظة.', 'مسؤول الشركة مسؤول عن المستخدمين الذين يعتمدهم وعن صلاحياتهم.', 'يُحظر محاولة اختراق النظام أو الوصول لبيانات شركة أخرى.'],
    privacyBody: ['نخزّن بيانات شركتك معزولة عن الشركات الأخرى، والحقول الحساسة والملفات مشفّرة.', 'لا نبيع بياناتك ولا نشاركها مع أطراف أخرى إلا مزوّد البريد الذي تحدده.', 'موقع الحضور يُسجَّل لحظة التسجيل فقط ولا نتتبّع الموظف بعدها.', 'يمكن للمسؤول طلب تصدير بياناتك أو حذفها.'],
  },
  en: {
    pricing: 'Pricing', months: 'months', year: 'year', users: 'users', back: 'Back', note: 'There is no free trial. Our team activates your subscription after payment; it is tied to your company and cannot be transferred.',
    terms: 'Terms of use', privacy: 'Privacy policy', draft: 'Draft: needs legal review before it is adopted.',
    termsBody: ['A subscription belongs to the registered company only and may not be shared or resold.', 'When it ends the system is read-only for 7 days, then locked until renewal. Your data is kept.', 'The company administrator is responsible for the users they approve and their permissions.', 'Attempting to break into the system or reach another company\'s data is prohibited.'],
    privacyBody: ['Your company data is isolated from other companies; sensitive fields and files are encrypted.', 'We do not sell your data or share it, except with the mail provider you configure.', 'Attendance location is recorded at the moment of the punch only; we do not track staff afterwards.', 'The administrator can request an export or deletion of your data.'],
  },
};

export function PricingPage() {
  const { t, lang } = useI18n(); const x = TXT[lang]; const d = useLoad(() => get('/public/plans'), []); const legal = useLegal();
  return <AuthLayout><h1>{x.pricing}</h1>
    {legal.d?.pricing && <div className="card"><LegalBody doc={legal.d.pricing} lang={lang} /></div>}
    {d.loading ? <Skeleton rows={3} /> : !d.data?.plans.length ? <div className="mute">{t('empty')}</div> : <PlansTable plans={d.data.plans} lang={lang} />}
    {!legal.d?.pricing && <p className="mute small">{x.note}</p>}<Link to="/login">{x.back}</Link></AuthLayout>;
}

/** The text comes from Studio (newest version). Until the owner has published one, the built-in draft is shown with a warning. */
export function LegalPage({ kind }: { kind: 'terms' | 'privacy' }) {
  const { lang } = useI18n(); const x = TXT[lang]; const { d, err } = useLegal(); const doc = d?.[kind];
  return <AuthLayout><h1>{x[kind]}</h1>
    {doc ? <LegalBody doc={doc} lang={lang} /> : d || err ? <><div className="banner warn">{x.draft}</div><ul className="stack">{(kind === 'terms' ? x.termsBody : x.privacyBody).map((l) => <li key={l}>{l}</li>)}</ul></> : <Skeleton rows={3} />}
    <Link to="/login">{x.back}</Link></AuthLayout>;
}

const DEL = {
  ar: { title: 'حذف الحساب', steps: ['افتح التطبيق أو الموقع وسجّل الدخول.', 'اذهب إلى الإعدادات ← ملفي الشخصي ← «حذف حسابي» وأدخل كلمة المرور.', 'يتوقف الدخول فوراً وتُمحى بياناتك الشخصية (الاسم، البريد، الهاتف، الصورة، المسمى).'], keep: 'تبقى سجلات العمل التي أدخلتها (ساعات، مصروفات) باسم «مستخدم محذوف» لأنها جزء من حسابات الشركة. مالك الشركة لا يحذف حسابه من هنا؛ لإغلاق الشركة وحذف بياناتها راسل جهة الدعم المذكورة في صفحة الاشتراك.', back: 'رجوع' },
  en: { title: 'Delete your account', steps: ['Open the app or the website and sign in.', 'Go to Settings > My profile > “Delete my account” and enter your password.', 'Sign-in stops immediately and your personal details (name, e-mail, phone, photo, job title) are erased.'], keep: 'Work records you entered (hours, expenses) remain under “Deleted user” because they are part of the company’s books. A company owner cannot delete the account here; to close a company and erase its data, contact support (see the Subscription page).', back: 'Back' },
};
export function DeleteAccountInfo() {
  const { lang } = useI18n(); const x = DEL[lang];
  return <AuthLayout><h1>{x.title}</h1><ol className="stack">{x.steps.map((l) => <li key={l}>{l}</li>)}</ol><p className="mute">{x.keep}</p><Link to="/login">{x.back}</Link></AuthLayout>;
}
