// Round-8 seed data (2026-11-28) — ported from the frontend's local arrays
// (JOBS_SEED, MEDS, VEHICLES, TEACHERS, MAINT_PRICES, SVC_PROVIDERS in
// frontend/index.html) into REAL server rows. ONE source of truth: seed.ts
// (fresh DB) and the round-8 boot heal in CatalogService/JobsService (live
// DB) both read these lists, so a fresh deploy and the live DB converge to
// the same catalog. Prices are copied EXACTLY from the frontend arrays.
// `bizId` is the frontend business id (resolved via vendorByBiz in seed);
// `vendorName` is the same business's nameAr (the heal's lookup key on the
// live DB, where ids are UUIDs, not biz ids). Never edit a price here
// without the frontend array changing too.

export interface R8Product {
  bizId: string;
  vendorName: string;
  nameAr: string;
  price: number;
  oldPrice?: number | null;
  description?: string;
  stock?: number;
  isAvailable?: boolean;
  imageUrl?: string;
  /** Fix round 10 follow-up (2026-11-29) — 'service' for a priced
   *  service, 'product' (default) for a sellable good. Set ONLY here
   *  in the seed data for the seeded demo services — never guessed
   *  from the name at runtime. */
  kind?: 'service' | 'product';
}

export interface R8Job {
  bizId: string;
  vendorName: string;
  title: string;
  companyName: string;
  location: string;
  salaryText: string;
  description: string;
  specialization: string;
}

/** JOBS_SEED (frontend) — vendor mapping kept EXACTLY as the frontend
 *  array has it (job2 belongs to مطعم دار الضيافة b-food1, job4 to مركز
 *  التفوق b-edu1); the employer name is the companyName in every case. */
export const JOBS_R8: R8Job[] = [
  {
    bizId: 'b-job1',
    vendorName: 'شركة النخبة للتوظيف',
    title: 'محاسب مالي',
    companyName: 'شركة النخبة للتوظيف',
    location: 'ديرب نجم',
    salaryText: '6000 جنيه',
    description:
      'محاسب خبرة سنتين على الأقل، إجادة الإكسل والبرامج المحاسبية، العمل من مقر الشركة بديرب نجم.',
    specialization: 'محاسبة',
  },
  {
    bizId: 'b-food1',
    vendorName: 'مطعم دار الضيافة',
    title: 'شيف مشويات',
    companyName: 'مطعم دار الضيافة',
    location: 'وسط البلد',
    salaryText: '7000 جنيه',
    description:
      'شيف مشويات خبرة 3 سنوات، العمل بنظام الورديات، وجبات مجانية وتأمين.',
    specialization: 'مطاعم وضيافة',
  },
  {
    bizId: 'b-job2',
    vendorName: 'بوابة وظائف ديرب',
    title: 'مسؤول توصيل مبيعات مواد غذائية',
    companyName: 'بوابة وظائف ديرب',
    location: 'الزقازيق وديرب نجم',
    salaryText: '5500 جنيه',
    description:
      'مسؤول توصيل مبيعات لتوزيع المواد الغذائية، راتب + عمولة، يشترط رخصة قيادة.',
    specialization: 'مبيعات',
  },
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    title: 'مدرس لغة إنجليزية',
    companyName: 'مركز التفوق التعليمي',
    location: 'ديرب نجم',
    salaryText: '5000 جنيه',
    description:
      'مدرس لغة إنجليزية للمرحلتين الإعدادية والثانوية، خبرة لا تقل عن سنتين.',
    specialization: 'تعليم',
  },
];

/** MEDS (frontend) — each drug assigned to exactly ONE pharmacy (its `biz`
 *  in the frontend array) so /drugs honestly shows which pharmacy stocks
 *  it. Unavailable drugs (avail:false) are seeded with stock 0 +
 *  isAvailable false — the search still lists them with inStock:false. */
const MED_IMG = 'https://images.unsplash.com/';
export const DRUGS_R8: R8Product[] = [
  {
    bizId: 'b-pha1',
    vendorName: 'صيدلية الشفاء',
    nameAr: 'باراسيتامول 500 (24 قرص)',
    price: 35,
    description: 'مسكن وخافض للحرارة — يُستخدم حسب إرشادات الصيدلي.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG + 'photo-1550572017-edd951b55104?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha1',
    vendorName: 'صيدلية الشفاء',
    nameAr: 'أموكسيسيلين 500 (مضاد حيوي — لا يُصرف إلا بروشتة)',
    price: 85,
    description: 'مضاد حيوي — لا يُصرف إلا بروشتة.',
    stock: 0,
    isAvailable: false,
    imageUrl:
      MED_IMG +
      'photo-1587854692152-cbe660dbde88?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha2',
    vendorName: 'صيدلية الحياة',
    nameAr: 'فيتامين د 1000 وحدة (30 كبسولة)',
    price: 120,
    description: 'مكمل فيتامين د — يُستخدم حسب إرشادات الصيدلي.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG +
      'photo-1607619056574-7b8d3ee536b2?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha1',
    vendorName: 'صيدلية الشفاء',
    nameAr: 'شراب كحة للأطفال 120 مل',
    price: 55,
    description: 'شراب كحة للأطفال — الجرعة حسب السن وإرشادات الصيدلي.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG +
      'photo-1584308666744-24d5c474f2ae?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha2',
    vendorName: 'صيدلية الحياة',
    nameAr: 'أوميبرازول 20 (للحموضة)',
    price: 70,
    description: 'للحموضة وارتجاع المريء — يُستخدم حسب إرشادات الصيدلي.',
    stock: 0,
    isAvailable: false,
    imageUrl:
      MED_IMG +
      'photo-1585435557343-3b092031a831?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha1',
    vendorName: 'صيدلية الشفاء',
    nameAr: 'قطرة عين مرطبة 10 مل',
    price: 45,
    description: 'قطرة مرطبة للعين — تُستخدم حسب الإرشادات.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG +
      'photo-1576671081837-49000212a370?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha2',
    vendorName: 'صيدلية الحياة',
    nameAr: 'سيفالكسين 500',
    price: 90,
    description: 'مضاد حيوي — لا يُصرف إلا بروشتة.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG +
      'photo-1584362917165-526a968579e8?auto=format&fit=crop&w=200&q=60',
  },
  {
    bizId: 'b-pha1',
    vendorName: 'صيدلية الشفاء',
    nameAr: 'بانتوبرازول 40',
    price: 95,
    description: 'للحموضة وارتجاع المريء — يُستخدم حسب إرشادات الصيدلي.',
    stock: 20,
    isAvailable: true,
    imageUrl:
      MED_IMG +
      'photo-1471864190281-a93a3070b6de?auto=format&fit=crop&w=200&q=60',
  },
];

/** Shop products — NEW server data (the frontend has no product arrays for
 *  the two shop vendors; both had ZERO products). Chosen 2026-11-28:
 *  b-shp2 (العطور الملكية): perfumes — عود / مسك / عطر فرنسي; b-shp1
 *  (مول ديرب التجاري): general goods / gifts. */
export const SHOP_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-shp2',
    vendorName: 'العطور الملكية',
    nameAr: 'عود ملكي شرقي (30 مل)',
    price: 450,
    description: 'عود شرقي فاخر — تركيبة ثابتة تدوم طوال اليوم.',
    stock: 10,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b3/Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg/960px-Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg',
  },
  {
    bizId: 'b-shp2',
    vendorName: 'العطور الملكية',
    nameAr: 'مسك أبيض نقي',
    price: 180,
    description: 'مسك أبيض أصلي للجسم والملابس.',
    stock: 15,
    imageUrl:
      'https://images.pexels.com/photos/15926320/pexels-photo-15926320/free-photo-of-white-vial-of-perfume.jpeg?auto=compress&w=1260&h=750&dpr=1',
  },
  {
    bizId: 'b-shp2',
    vendorName: 'العطور الملكية',
    nameAr: 'عطر فرنسي «ليالي باريس» (100 مل)',
    price: 650,
    oldPrice: 750,
    description: 'عطر فرنسي زهري — زجاجة 100 مل.',
    stock: 8,
    imageUrl:
      'https://images.pexels.com/photos/32645088/pexels-photo-32645088/free-photo-of-elegant-perfume-bottle-on-minimalist-background.jpeg?auto=compress&w=1260&h=750&dpr=1',
  },
  {
    bizId: 'b-shp2',
    vendorName: 'العطور الملكية',
    nameAr: 'عطر عود وعنبر (50 مل)',
    price: 520,
    description: 'مزيج العود والعنبر الشرقي — زجاجة 50 مل.',
    stock: 8,
    imageUrl:
      'https://images.pexels.com/photos/12402362/pexels-photo-12402362.jpeg?auto=compress&w=1260&h=750&dpr=1',
  },
  {
    bizId: 'b-shp2',
    vendorName: 'العطور الملكية',
    nameAr: 'مسك الطهارة (12 مل)',
    price: 120,
    description: 'مسك الطهارة الأصلي — زجاجة 12 مل.',
    stock: 20,
    imageUrl:
      'https://images.pexels.com/photos/16198425/pexels-photo-16198425/free-photo-of-vial-of-perfume.jpeg?auto=compress&w=1260&h=750&dpr=1',
  },
  {
    bizId: 'b-shp1',
    vendorName: 'مول ديرب التجاري',
    nameAr: 'طقم هدايا (عطر + شمعة)',
    price: 350,
    description: 'طقم هدايا جاهز للتغليف — عطر صغير وشمعة معطرة.',
    stock: 12,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/7/79/A_Suma-perfume_by_Coty.1.jpg/960px-A_Suma-perfume_by_Coty.1.jpg',
  },
  {
    bizId: 'b-shp1',
    vendorName: 'مول ديرب التجاري',
    nameAr: 'شنطة يد جلد طبيعي',
    price: 480,
    description: 'شنطة يد جلد طبيعي — تصميم عملي بألوان متعددة.',
    stock: 6,
    imageUrl:
      'https://images.pexels.com/photos/26736140/pexels-photo-26736140/free-photo-of-black-elegant-leather-handbag-against-white-background.jpeg?auto=compress&w=1260&h=750&dpr=1',
  },
  {
    bizId: 'b-shp1',
    vendorName: 'مول ديرب التجاري',
    nameAr: 'ساعة يد كلاسيكية',
    price: 750,
    oldPrice: 900,
    description: 'ساعة يد كلاسيكية — مقاومة للماء وضمان سنة.',
    stock: 5,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/0/0d/Zenith_Watches_-_Zenith_Men%27s_TimeComand_Wrist_Watch%2C_Quartz_Movement%2C_Analog_Time_With_LED_Digital_Readout%2C_Original_Watch_Band%2C_Swiss-Made%2C_Circa_1970s_%2824941225578%29.jpg/960px-thumbnail.jpg',
  },
  {
    bizId: 'b-shp1',
    vendorName: 'مول ديرب التجاري',
    nameAr: 'لعبة أطفال تعليمية',
    price: 220,
    description: 'لعبة تعليمية تنمّي مهارات الأطفال من سن 3 سنوات.',
    stock: 18,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/6/65/Wooden_toy_castle.jpg/960px-Wooden_toy_castle.jpg',
  },
  {
    bizId: 'b-shp1',
    vendorName: 'مول ديرب التجاري',
    nameAr: 'طقم أكواب زجاج (6 قطع)',
    price: 160,
    description: 'طقم أكواب زجاجية أنيقة للضيافة اليومية.',
    stock: 14,
  },
];

/** VEHICLES (frontend) — vendor mapping kept as the array has it: vh4
 *  (battery) belongs to b-car2 (مركز الأمان), the rest to b-car1. */
export const VEHICLE_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-car1',
    vendorName: 'معرض النور للسيارات',
    nameAr: 'هيونداي إلنترا 2019',
    price: 720000,
    description:
      'حالة ممتازة، فحص كامل متاح بالمعرض، صيانة دورية بالتوكيل. — موديل 2019 — عداد 85000 كم.',
    stock: 1,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/5/52/2019_Hyundai_Elantra_Sedan.jpg/960px-2019_Hyundai_Elantra_Sedan.jpg',
  },
  {
    bizId: 'b-car1',
    vendorName: 'معرض النور للسيارات',
    nameAr: 'شيفروليه أوبترا 2025',
    price: 890000,
    description:
      'زيرو، ضمان الوكيل 3 سنوات، تقسيط عبر البنوك. — موديل 2025 — عداد 0 كم.',
    stock: 1,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/e/eb/Chevrolet_Sail_LTZ_2024.jpg/960px-Chevrolet_Sail_LTZ_2024.jpg',
  },
  {
    bizId: 'b-car1',
    vendorName: 'معرض النور للسيارات',
    nameAr: 'موتوسيكل هوندا 150 — 2022',
    price: 68000,
    description:
      'استخدام شخصي خفيف، أوراق سارية. — موديل 2022 — عداد 12000 كم.',
    stock: 1,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/2/28/2023_Honda_CB150R_ABS.jpg/960px-2023_Honda_CB150R_ABS.jpg',
  },
  {
    bizId: 'b-car2',
    vendorName: 'مركز الأمان لصيانة السيارات',
    nameAr: 'بطارية سيارة 70 أمبير (جديدة بضمان)',
    price: 3200,
    description:
      'بطارية جافة بضمان سنة مع تركيب مجاني داخل المركز. — موديل 2025.',
    stock: 8,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/0/04/Batterie_TUNDRA_EFB.jpg',
  },
  {
    bizId: 'b-car1',
    vendorName: 'معرض النور للسيارات',
    nameAr: 'كيا سيراتو 2016',
    price: 560000,
    description:
      'أوتوماتيك، رش خارجي نظافة، موتور وعفشة بحالة جيدة. — موديل 2016 — عداد 132000 كم.',
    stock: 1,
    imageUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/f/fb/%2714-%2716_Kia_Forte.jpg/960px-%2714-%2716_Kia_Forte.jpg',
  },
];

/** MAINT_PRICES (frontend) — the 4 car-maintenance services of b-car2.
 *  Name carries the service; the price IS the frontend's «كشف مبدئي». */
export const MAINT_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-car2',
    vendorName: 'مركز الأمان لصيانة السيارات',
    nameAr: 'صيانة سيارات — ميكانيكا (كشف مبدئي)',
    price: 150,
    description: 'خدمة ميكانيكا في مركز الأمان — كشف مبدئي 150 جنيه.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-car2',
    vendorName: 'مركز الأمان لصيانة السيارات',
    nameAr: 'صيانة سيارات — كهرباء سيارات (كشف مبدئي)',
    price: 120,
    description: 'خدمة كهرباء سيارات في مركز الأمان — كشف مبدئي 120 جنيه.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-car2',
    vendorName: 'مركز الأمان لصيانة السيارات',
    nameAr: 'صيانة سيارات — غسيل وتلميع',
    price: 80,
    description: 'غسيل وتلميع سيارات في مركز الأمان.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-car2',
    vendorName: 'مركز الأمان لصيانة السيارات',
    nameAr: 'صيانة سيارات — إطارات وبطاريات',
    price: 100,
    description: 'خدمة إطارات وبطاريات في مركز الأمان.',
    stock: 99,
    kind: 'service',
  },
  /* R35 (D-27) — mobile repair as service-kind products with a booking
     path (same pattern as the car services above): b-mob2 advertises
     screen/battery repair but had no service product, so repair could
     never be booked. */
  {
    bizId: 'b-mob2',
    vendorName: 'عالم الموبايلات والصيانة',
    nameAr: 'صيانة موبايلات — فحص وإصلاح',
    price: 50,
    description:
      'فحص وتشخيص عطل الموبايل وإصلاحه (شاشة، بطارية، سوفت وير) مع ضمان على الإصلاح.',
    stock: 99,
    kind: 'service',
  },
];

/** TEACHERS (frontend) — courses as products. Name = subject + teacher;
 *  description carries teacher / subject / stage / kind + the original
 *  desc. tc4 belongs to b-edu2 (حضانة براعم المستقبل) as the array says. */
// Cluster-B layer2 (2026-12-22): courses ARE bookable services.
// Without kind:'service' they seeded as physical products and the
// P0-1 booking guard refused every lesson booking (resource price
// 0 + course product rejected) — the seeded lesson flow was dead.
// The boot heal in catalog.module backfills kind on live rows.
export const COURSE_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    nameAr: 'رياضيات — أ. محمد الشريف',
    price: 100,
    description:
      'مدرس رياضيات بخبرة 15 سنة — الحصة ساعتان بمجموعات صغيرة. — المادة: رياضيات — المرحلة: المرحلة الثانوية — النوع: مدرس.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    nameAr: 'لغة إنجليزية — أ. سارة نبيل',
    price: 80,
    description:
      'تأسيس ومحادثة بأسلوب تفاعلي — الحصة 90 دقيقة. — المادة: لغة إنجليزية — المرحلة: المرحلة الإعدادية — النوع: مدرسة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    nameAr: 'فيزياء — مجموعة الفيزياء — مركز التفوق',
    price: 120,
    description:
      'مجموعة فيزياء للصف الثالث الثانوي مع اختبارات دورية. — المادة: فيزياء — المرحلة: المرحلة الثانوية — النوع: مركز دروس.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-edu2',
    vendorName: 'حضانة براعم المستقبل',
    nameAr: 'تأسيس أطفال — حضانة براعم المستقبل — يوم تعريفي',
    price: 50,
    description:
      'يوم تعريفي كامل للطفل وولي الأمر داخل الحضانة (منهج منتسوري). — المادة: تأسيس أطفال — المرحلة: رياض أطفال — النوع: حضانة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    nameAr: 'لغات — دورة محادثة اللغة الإنجليزية',
    price: 600,
    description:
      'دورة 8 حصص محادثة للمستوى المتوسط — شهادة حضور. — المادة: لغات — المرحلة: كبار — النوع: دورة تدريبية.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-edu1',
    vendorName: 'مركز التفوق التعليمي',
    nameAr: 'تدريب مهني — دورة صيانة الموبايلات (تدريب مهني)',
    price: 800,
    description:
      'دورة عملية 6 حصص: فك وتركيب ولحام وتشخيص أعطال. — المادة: تدريب مهني — المرحلة: كبار — النوع: دورة تدريبية.',
    stock: 99,
    kind: 'service',
  },
];

/** SVC_PROVIDERS (frontend) — the 21 home-service providers as products.
 *  Split by service type between the two home-service vendors: electrical
 *  / plumbing / carpentry / appliance repair → b-hsv1 (أبو يوسف — كهرباء
 *  وصيانة); painting / AC / cleaning / pest control / furniture moving /
 *  gardens → b-hsv2 (شركة اللمسة للنظافة ونقل الأثاث). Description
 *  carries the service type and ETA only — never an invented rating. */
export const HOME_SERVICE_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'أبو أحمد — سباكة وتأسيس',
    price: 250,
    description: 'خدمة منزلية — سباكة — الوصول: خلال ساعتين.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'محمود السباك',
    price: 200,
    description: 'خدمة منزلية — سباكة — الوصول: اليوم مساءً.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'شركة النيل لأعمال السباكة',
    price: 300,
    description: 'خدمة منزلية — سباكة — الوصول: خلال ساعة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'أبو يوسف — كهرباء وصيانة',
    price: 220,
    description: 'خدمة منزلية — كهرباء — الوصول: خلال ساعة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'م. سامح — كهربائي معتمد',
    price: 180,
    description: 'خدمة منزلية — كهرباء — الوصول: خلال 3 ساعات.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'ورشة الحاج رضوان للنجارة',
    price: 350,
    description: 'خدمة منزلية — نجارة — الوصول: غدًا صباحًا.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'أحمد النجار',
    price: 280,
    description: 'خدمة منزلية — نجارة — الوصول: اليوم.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'مركز الصيانة المتحد',
    price: 260,
    description: 'خدمة منزلية — صيانة أجهزة — الوصول: زيارة اليوم.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv1',
    vendorName: 'أبو يوسف — كهرباء وصيانة',
    nameAr: 'أبو يوسف — صيانة أجهزة',
    price: 230,
    description: 'خدمة منزلية — صيانة أجهزة — الوصول: خلال ساعتين.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'اللمسة الذهبية للدهانات',
    price: 900,
    description: 'خدمة منزلية — دهانات — الوصول: معاينة اليوم.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'خالد — نقاش',
    price: 750,
    description: 'خدمة منزلية — دهانات — الوصول: معاينة غدًا.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'كول إير — فك وتركيب وصيانة تكييف',
    price: 400,
    description: 'خدمة منزلية — تكييف — الوصول: خلال ساعتين.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'م. عمر — صيانة تكييف',
    price: 320,
    description: 'خدمة منزلية — تكييف — الوصول: اليوم مساءً.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'شركة اللمسة للنظافة',
    price: 450,
    description: 'خدمة منزلية — تنظيف — الوصول: غدًا صباحًا.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'فريق نظافة ديرب',
    price: 380,
    description: 'خدمة منزلية — تنظيف — الوصول: اليوم.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'بيست كنترول ديرب',
    price: 500,
    description: 'خدمة منزلية — مكافحة حشرات — الوصول: اليوم مساءً.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'الأمان لمكافحة الحشرات',
    price: 420,
    description: 'خدمة منزلية — مكافحة حشرات — الوصول: غدًا.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'النور لنقل الأثاث',
    price: 800,
    description: 'خدمة منزلية — نقل أثاث — الوصول: حسب الحجز.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'شركة اللمسة للنقل',
    price: 950,
    description: 'خدمة منزلية — نقل أثاث — الوصول: حسب الحجز.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'أبو كريم — تنسيق حدائق',
    price: 300,
    description: 'خدمة منزلية — حدائق — الوصول: غدًا.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-hsv2',
    vendorName: 'شركة اللمسة للنظافة ونقل الأثاث',
    nameAr: 'مشتل الوادي — صيانة حدائق',
    price: 350,
    description: 'خدمة منزلية — حدائق — الوصول: اليوم.',
    stock: 99,
    kind: 'service',
  },
];

/** §14 transport (R35 D-22) — the priced service offerings that make
 *  the transport request flow demonstrable end to end: the offers
 *  step matches a priced service product whose name/description names
 *  the requested type, so each transport vendor needs at least one.
 *  Prices are the vendors' base prices (starting from); the final
 *  price is agreed with the vendor for the actual distance/load. */
export const TRANSPORT_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-trn1',
    vendorName: 'ديرب إكسبريس للتوصيل',
    nameAr: 'توصيل طلبات — داخل ديرب نجم',
    price: 25,
    description: 'توصيل طلبات وطرود داخل ديرب نجم وقراها — السعر حسب المسافة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-trn1',
    vendorName: 'ديرب إكسبريس للتوصيل',
    nameAr: 'نقل بضائع — داخل المحافظة',
    price: 150,
    description:
      'نقل بضائع داخل المحافظة بسيارات مجهزة — السعر حسب الحمولة والمسافة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-trn2',
    vendorName: 'النور لنقل الأثاث',
    nameAr: 'النور لنقل الأثاث',
    price: 600,
    description: 'نقل أثاث داخل المحافظة بعمالة مدربة — فك وتركيب وتغليف.',
    stock: 99,
    kind: 'service',
  },
];

/** All round-8 products in one list (8 drugs + 10 shop + 5 vehicles +
 *  4 maintenance + 6 courses + 21 home services + 3 transport = 57). */
/** R35-HALLS (D-21, §13 sub-services): the events sub-services as
 *  priced kind='service' products on the only non-hall events vendor
 *  (b-evt2, استوديو النجم للتصوير) — photography is that studio's
 *  real business, so these three packages are its own services, not
 *  invented catalogue rows. They are bookable through the existing
 *  POST /bookings/service endpoint (createServiceBooking) via the new
 *  services entry point on the vendor page; DJ / organiser / décor /
 *  dress-rental vendors do not exist yet, so no products are seeded
 *  for them — that is next-round scope, not this minimal path. */
export const EVENTS_SVC_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-evt2',
    vendorName: 'استوديو النجم للتصوير',
    nameAr: 'تصوير فرح كامل — صور + فيديو',
    price: 5000,
    description: 'تغطية كاملة للفرح: تصوير فوتوغرافي + فيديو احترافي + ألبوم.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-evt2',
    vendorName: 'استوديو النجم للتصوير',
    nameAr: 'تصوير خطوبة',
    price: 2500,
    description: 'جلسة تصوير خطوبة كاملة داخل الاستوديو أو في القاعة.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-evt2',
    vendorName: 'استوديو النجم للتصوير',
    nameAr: 'فيديو احترافي للمناسبة',
    price: 3000,
    description: 'فيلم قصير احترافي للمناسبة بمونتاج كامل.',
    stock: 99,
    kind: 'service',
  },
];

/** All round-8 products in one list (8 drugs + 10 shop + 5 vehicles +
 *  4 maintenance + 6 courses + 21 home services + 3 transport + 3 events services + 4 mobile repair = 64). */

/** R35 (D-27) — MOBILE_REPAIR (frontend): b-mob2 "عالم الموبايلات
 *  والصيانة" advertises screen / battery repair but had NO
 *  kind='service' product, so repair could never be booked
 *  (w8IsServiceProduct is false without kind:'service') and the page
 *  only sold products. Mirror MAINT_PRODUCTS_R8 (cars): four bookable
 *  repair services with prices, seeded on fresh DBs. */
export const MOBILE_REPAIR_PRODUCTS_R8: R8Product[] = [
  {
    bizId: 'b-mob2',
    vendorName: 'عالم الموبايلات والصيانة',
    nameAr: 'تغيير شاشة الموبايل',
    price: 1200,
    description: 'تغيير شاشة موبايل مكسورة أو تالفة — قطع أصلية مع ضمان.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-mob2',
    vendorName: 'عالم الموبايلات والصيانة',
    nameAr: 'تغيير بطارية الموبايل',
    price: 600,
    description: 'استبدال بطارية ضعيفة أو منتفخة بأخرى جديدة أصلية.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-mob2',
    vendorName: 'عالم الموبايلات والصيانة',
    nameAr: 'إصلاح منفذ الشحن',
    price: 350,
    description: 'إصلاح أو تغيير منفذ الشحن عند توقف الشحن أو ضعف الاتصال.',
    stock: 99,
    kind: 'service',
  },
  {
    bizId: 'b-mob2',
    vendorName: 'عالم الموبايلات والصيانة',
    nameAr: 'صيانة برمجية للموبايل',
    price: 250,
    description: 'إصلاح مشاكل النظام والتطبيقات وتسريع الجهاز وإعادة ضبطه.',
    stock: 99,
    kind: 'service',
  },
];
export const ALL_R8_PRODUCTS: R8Product[] = [
  ...DRUGS_R8,
  ...SHOP_PRODUCTS_R8,
  ...VEHICLE_PRODUCTS_R8,
  ...MAINT_PRODUCTS_R8,
  ...COURSE_PRODUCTS_R8,
  ...HOME_SERVICE_PRODUCTS_R8,
  ...TRANSPORT_PRODUCTS_R8,
  ...EVENTS_SVC_PRODUCTS_R8,
  ...MOBILE_REPAIR_PRODUCTS_R8,
];
