// ترجمة المحتوى تلقائيًا حسب لغة شاشة المشاهد (أحمد 2026-12-15):
// أي تاجر/شركة/أي حد يضيف منتج أو خدمة أو نشاط أو إعلان أو وظيفة
// أو فعالية بالعربي تظهر بالإنجليزي للي فاتح الشاشة بالإنجليزي،
// والعكس صحيح. الأصل يفضل محفوظًا حرفيًا في الحقل اللي صاحبه
// كتبه فيه (title/nameAr/description...) — لا يُستبدل أبدًا
// بترجمته في الحفظ ولا في العرض — والترجمة في الحقل المنفصل
// (*En) وقابلة للتعديل من صاحبها. لو الأصل نفسه إنجليزي فحقل
// الإنجليزي هو الأصل حرفيًا، واختيار لغة المشاهد يعرض من
// الحقلين من غير ما يمسح الأصل.
//
// الآلية بصراحة (نفس تصميم فريق مناطق التوصيل place-name-en):
// لا خدمة ترجمة خارجية — المجاني بلا بطاقة غير مضمون الاستمرار
// ولا حصته تكفي، وأسماء الأشخاص/التجار/الماركات لا تُترجم معناها
// أصلًا. لذلك: قاموس كلمات منتجات/خدمات شائعة عربي↔إنجليزي،
// والباقي عربي→إنجليزي يُنطق صوتيًا (transliteration) وإنجليزي→
// عربي يفضل كما هو (ماركة/اسم علم). الأرقام والأسعار لا تتغير
// قيمتها أبدًا. الحد الصريح: دي ترجمة قاموسية لا ترجمة آلية كاملة
// للجمل الحرة — صاحب المحتوى يقدر يعدّل الترجمة بنفسه وتعديله
// لا يُمسح إلا لو غيّر الأصل أو مسح الترجمة (فترجع تتولد).

const scalarText = (v: unknown): string =>
  typeof v === 'string' ||
  typeof v === 'number' ||
  typeof v === 'bigint' ||
  typeof v === 'boolean'
    ? String(v)
    : '';
// علامات خانات داخلية (حروف تحكم لا تظهر في نص حقيقي) لحماية
// العبارات/الماركات أثناء الترجمة كلمة-كلمة.
const SLOT_A = String.fromCharCode(1);
const SLOT_B = String.fromCharCode(2);
const SLOT_C = String.fromCharCode(3);
const SLOT_D = String.fromCharCode(4);
const SLOT_AB_RE = new RegExp(`^${SLOT_A}(\\d+)${SLOT_B}([.,،:;!?؟()\\-/]*)$`);
const SLOT_AB_EN_RE = new RegExp(`^${SLOT_A}(\\d+)${SLOT_B}([.,:;!?()\\-/]*)$`);
const SLOT_CD_RE = new RegExp(`${SLOT_C}(\\d+)${SLOT_D}`, 'g');

/** عبارات متعددة الكلمات أولًا (قبل كلمة-كلمة). */
const PHRASES: Array<[string, string]> = [
  ['زيت زيتون', 'Olive Oil'],
  ['زيت عباد الشمس', 'Sunflower Oil'],
  ['صدور فراخ', 'Chicken Breast'],
  ['صدور دجاج', 'Chicken Breast'],
  ['لحم بقري', 'Beef'],
  ['لحم ضأن', 'Lamb'],
  ['كبدة بلدي', 'Local Liver'],
  ['جبنة قريش', 'Cottage Cheese'],
  ['جبنة رومي', 'Rumi Cheese'],
  ['جبنة بيضاء', 'White Cheese'],
  ['لبن رايب', 'Rayeb Milk'],
  ['عصير برتقال', 'Orange Juice'],
  ['عصير مانجو', 'Mango Juice'],
  ['مياه معدنية', 'Mineral Water'],
  ['سكر أبيض', 'White Sugar'],
  ['دقيق فاخر', 'Premium Flour'],
  ['أرز بسمتي', 'Basmati Rice'],
  ['أرز مصري', 'Egyptian Rice'],
  ['مكرونة اسباجتي', 'Spaghetti Pasta'],
  ['صلصة طماطم', 'Tomato Sauce'],
  ['فول مدمس', 'Fava Beans'],
  ['طعمية سخنة', 'Hot Falafel'],
  ['عيش بلدي', 'Baladi Bread'],
  ['عيش فينو', 'Fino Bread'],
  ['حلاوة طحينية', 'Halawa Tahini'],
  ['عسل نحل', 'Honey'],
  ['عسل أسود', 'Black Honey'],
  ['شاي أحمر', 'Black Tea'],
  ['قهوة تركي', 'Turkish Coffee'],
  ['قهوة عربي', 'Arabic Coffee'],
  ['نسكافيه جولد', 'Nescafe Gold'],
  ['فراخ مشوية', 'Grilled Chicken'],
  ['فراخ محمرة', 'Fried Chicken'],
  ['كفتة مشوية', 'Grilled Kofta'],
  ['مشويات مشكلة', 'Mixed Grill'],
  ['بيتزا مارجريتا', 'Margherita Pizza'],
  ['بيتزا خضار', 'Vegetable Pizza'],
  ['ساندويتش فراخ', 'Chicken Sandwich'],
  ['برجر لحم', 'Beef Burger'],
  ['برجر فراخ', 'Chicken Burger'],
  ['بطاطس محمرة', 'French Fries'],
  ['سلطة خضراء', 'Green Salad'],
  ['سلطة طحينة', 'Tahini Salad'],
  ['شوربة عدس', 'Lentil Soup'],
  ['محشي ورق عنب', 'Stuffed Vine Leaves'],
  ['أم علي', 'Om Ali'],
  ['رز بلبن', 'Rice Pudding'],
  ['كنافة نابلسية', 'Nabulsi Kunafa'],
  ['بسبوسة سادة', 'Plain Basbousa'],
  ['تيشيرت قطن', 'Cotton T-Shirt'],
  ['قميص رجالي', 'Men Shirt'],
  ['بنطلون جينز', 'Jeans Pants'],
  ['فستان سهرة', 'Evening Dress'],
  ['عباية سوداء', 'Black Abaya'],
  ['حذاء رياضي', 'Sports Shoes'],
  ['شنطة يد', 'Handbag'],
  ['ساعة يد', 'Wrist Watch'],
  ['نظارة شمس', 'Sunglasses'],
  ['عطر رجالي', 'Men Perfume'],
  ['عطر حريمي', 'Women Perfume'],
  ['كريم مرطب', 'Moisturizing Cream'],
  ['شامبو شعر', 'Hair Shampoo'],
  ['صابون طبيعي', 'Natural Soap'],
  ['معجون أسنان', 'Toothpaste'],
  ['فرشاة أسنان', 'Toothbrush'],
  ['حفاضات أطفال', 'Baby Diapers'],
  ['لبن أطفال', 'Baby Milk'],
  ['موبايل سامسونج', 'Samsung Mobile'],
  ['سماعات بلوتوث', 'Bluetooth Headphones'],
  ['شاحن سريع', 'Fast Charger'],
  ['كابل شحن', 'Charging Cable'],
  ['جراب موبايل', 'Mobile Case'],
  ['شاشة حماية', 'Screen Protector'],
  ['لابتوب مستعمل', 'Used Laptop'],
  ['ثلاجة بابين', 'Two-Door Refrigerator'],
  ['غسالة أوتوماتيك', 'Automatic Washing Machine'],
  ['تكييف سبليت', 'Split Air Conditioner'],
  ['مروحة سقف', 'Ceiling Fan'],
  ['سخان مياه', 'Water Heater'],
  ['شقة للبيع', 'Apartment for Sale'],
  ['شقة للإيجار', 'Apartment for Rent'],
  ['أرض للبيع', 'Land for Sale'],
  ['محل تجاري', 'Commercial Shop'],
  ['سيارة مستعملة', 'Used Car'],
  ['سيارة جديدة', 'New Car'],
  ['تأجير سيارات', 'Car Rental'],
  ['صيانة سيارات', 'Car Maintenance'],
  ['غسيل سيارات', 'Car Wash'],
  ['قطع غيار', 'Spare Parts'],
  ['كشف طبي', 'Medical Checkup'],
  ['تحاليل طبية', 'Medical Tests'],
  ['أشعة سينية', 'X-Ray'],
  ['دواء ضغط', 'Blood Pressure Medicine'],
  ['فيتامين سي', 'Vitamin C'],
  ['مسكن ألم', 'Painkiller'],
  ['خدمة تنظيف', 'Cleaning Service'],
  ['خدمة صيانة', 'Maintenance Service'],
  ['سباكة وصيانة', 'Plumbing and Maintenance'],
  ['نقل عفش', 'Furniture Moving'],
  ['توصيل طلبات', 'Order Delivery'],
  ['حجز ملعب', 'Field Booking'],
  ['ملعب كرة قدم', 'Football Field'],
  ['قاعة أفراح', 'Wedding Hall'],
  ['تصوير أفراح', 'Wedding Photography'],
  ['دروس خصوصية', 'Private Lessons'],
  ['كورس إنجليزي', 'English Course'],
  ['تعليم قيادة', 'Driving Lessons'],
  ['وظيفة شاغرة', 'Job Vacancy'],
  ['مطلوب موظف', 'Employee Wanted'],
  ['مطلوب مندوب', 'Courier Wanted'],
  ['دوام كامل', 'Full Time'],
  ['دوام جزئي', 'Part Time'],
  ['خبرة سابقة', 'Previous Experience'],
  ['إيصال مكرر', 'Duplicate receipt'],
  ['الطلب غير صحيح', 'Invalid request'],
  // R3 EN residue (2026-12-17): demo/seed names + estate phrases that
  // reached the EN screen as transliteration gibberish or raw Arabic.
  ['مطعم الشيف', 'Al-Chef Restaurant'],
  ['سوبر ماركت الخير', 'Al-Khair Supermarket'],
  ['مول ديرب للأزياء', 'Diarb Fashion Mall'],
  ['محل النور للموبايلات', 'Al-Nour Mobile Shop'],
  ['وسط البلد', 'Downtown'],
  ['شارع النصر', 'Al-Nasr Street'],
  ['تشطيب سوبر لوكس', 'super-lux finishing'],
  ['الدور الثالث', 'third floor'],
  ['قريبة من كل الخدمات', 'close to all services'],
  ['قريبة من المدارس والسوق', 'Close to schools and the market'],
  ['معلن تجريبي', 'Demo advertiser'],
  ['خصم ترحيبي', 'Welcome discount'],
  ['أول طلب', 'first order'],
  ['على الفحم', 'on charcoal'],
  ['عزل ضوضاء', 'Noise isolation'],
  ['قصّة عصرية', 'modern cut'],
  ['قصة عصرية', 'modern cut'],
  ['جبن عكاوي', 'Akkawi cheese'],
  ['قطر خفيف', 'light syrup'],
  ['قطر تقيل', 'heavy syrup'],
  ['قطر ثقيل', 'heavy syrup'],
  ['ساعة واحدة', 'one hour'],
  ['لا يحتوي على', 'does not contain'],
  ['لا يحتوي', 'does not contain'],
  ['خالي من', 'free from'],
  ['خالٍ من', 'free from'],
  ['مرضى الضغط', 'blood-pressure patients'],
  ['غير متاح', 'unavailable'],
  ['لا توصيل', 'no delivery'],
  ['زيت نقي', 'Pure oil'],
  ['مواد غذائية', 'Groceries'],
  ['أبو أحمد', 'Abu Ahmed'],
  ['زيت زيتون بكر', 'Extra Virgin Olive Oil'],
  ['صلاحية طويلة', 'long shelf life'],
  ['وصلاحية طويلة', 'and long shelf life'],
  ['مدة الصلاحية', 'shelf life'],
  ['نفس اليوم', 'the same day'],
  ['كل يوم', 'every day'],
  ['توصيل مجاني', 'Free Delivery'],
  ['شحن مجاني', 'Free Shipping'],
  ['الدفع عند الاستلام', 'Cash on Delivery'],
  ['اطلب الآن', 'Order Now'],
  ['احجز الآن', 'Book Now'],
  ['لفترة محدودة', 'for a limited time'],
  ['صناعة مصرية', 'Egyptian Made'],
  ['غرفة نوم', 'Bedroom'],
  ['متر مربع', 'Square Meters'],
  ['قريب من الخدمات', 'close to services'],
  ['بضمان سنة', 'with one-year warranty'],
  // ADV5 catalog P1-2: dosage/safety phrases — never transliterated.
  ['لا يصلح', 'not suitable'],
  ['قرص صلب', 'hard disk'],
  ['قرص دواء', 'tablet'],
  ['مضاد حيوي', 'antibiotic'],
  ['خافض حرارة', 'antipyretic'],
  ['مكمل غذائي', 'dietary supplement'],
  ['قبل الأكل', 'before meals'],
  ['بعد الأكل', 'after meals'],
  ['على الريق', 'on an empty stomach'],
  ['عند اللزوم', 'as needed'],
  ['استشارة الطبيب', 'consult a doctor'],
  ['ثلاث مرات', 'three times'],
  ['مرتين يوميا', 'twice daily'],
  ['مرة يوميا', 'once daily'],
  ['مرة واحدة', 'once'],
  ['يحفظ بعيدا عن متناول الأطفال', 'keep out of reach of children'],
  ['شراب دواء', 'syrup'],
  // i18n8 P1-3: polysemous words translate ONLY in a disambiguating
  // phrase; alone they are unknown -> original + language label,
  // never a confident wrong meaning (مضاد≠antibiotic alone).
  ['مضاد التهاب', 'anti-inflammatory'],
  ['مضاد للالتهاب', 'anti-inflammatory'],
  ['مضاد أكسدة', 'antioxidant'],
  ['مضاد للأكسدة', 'antioxidant'],
  ['مضاد بكتيريا', 'antibacterial'],
  ['مضاد للبكتيريا', 'antibacterial'],
  ['مضاد فيروسات', 'antiviral'],
  ['مضاد للفيروسات', 'antiviral'],
  ['مضاد فطريات', 'antifungal'],
  ['مضاد للفطريات', 'antifungal'],
  ['مضاد حساسية', 'anti-allergy'],
  ['مضاد للحساسية', 'anti-allergy'],
  ['شراب كحة', 'cough syrup'],
  ['شراب سعال', 'cough syrup'],
  ['شراب أطفال', "children's syrup"],
  ['شراب قطن', 'cotton socks'],
  ['شراب رجالي', "men's socks"],
  ['شراب حريمي', "women's socks"],
  ['شراب رياضي', 'sports socks'],
  ['جوز شراب', 'pair of socks'],
  ['قرص واحد', 'one tablet'],
  ['قرص فوار', 'effervescent tablet'],
  ['فول سوداني', 'peanuts'],
  ['أكل حار', 'spicy food'],
  ['طعام حار', 'spicy food'],
  ['صلصة حارة', 'hot sauce'],
  ['فراخ حارة', 'spicy chicken'],
  ['فلفل حار', 'hot pepper'],
  ['جو حار', 'hot weather'],
  ['طقس حار', 'hot weather'],
  ['كشف طبي', 'medical checkup'],
  ['كشف حساب', 'account statement'],
  ['كشف نظر', 'eye exam'],
  ['كشف أسنان', 'dental checkup'],
  ['موعد كشف', 'checkup appointment'],
  ['سعر الكشف', 'checkup price'],
  ['عرض خاص', 'special offer'],
  ['عرض اليوم', "today's offer"],
  ['عرض سعر', 'price quote'],
  ['عرض تقديمي', 'presentation'],
  ['دور أرضي', 'ground floor'],
  ['الدور الأرضي', 'the ground floor'],
  ['دور أول', 'first floor'],
  ['الدور الأول', 'the first floor'],
  ['دور ثاني', 'second floor'],
  ['الدور الثاني', 'the second floor'],
  ['بعيدا عن متناول الأطفال', 'out of reach of children'],
];

/** قاموس كلمات مفردة عربي -> إنجليزي (منتجات/خدمات/محتوى عام). */
const WORDS: Record<string, string> = {
  // أكل وشرب
  فراخ: 'Chicken',
  دجاج: 'Chicken',
  لحم: 'Meat',
  لحمة: 'Meat',
  كفتة: 'Kofta',
  كباب: 'Kebab',
  سمك: 'Fish',
  جمبري: 'Shrimp',
  كبدة: 'Liver',
  سجق: 'Sausage',
  بسطرمة: 'Pastrami',
  لانشون: 'Luncheon',
  جبنة: 'Cheese',
  لبن: 'Milk',
  حليب: 'Milk',
  زبادي: 'Yogurt',
  قشطة: 'Cream',
  زبدة: 'Butter',
  سمن: 'Ghee',
  بيض: 'Eggs',
  خبز: 'Bread',
  عيش: 'Bread',
  أرز: 'Rice',
  رز: 'Rice',
  مكرونة: 'Pasta',
  دقيق: 'Flour',
  سكر: 'Sugar',
  ملح: 'Salt',
  زيت: 'Oil',
  خل: 'Vinegar',
  صلصة: 'Sauce',
  طماطم: 'Tomato',
  بطاطس: 'Potato',
  بصل: 'Onion',
  ثوم: 'Garlic',
  خيار: 'Cucumber',
  جزر: 'Carrot',
  فلفل: 'Pepper',
  باذنجان: 'Eggplant',
  كوسة: 'Zucchini',
  ملوخية: 'Molokhia',
  بامية: 'Okra',
  سبانخ: 'Spinach',
  خس: 'Lettuce',
  جرجير: 'Arugula',
  بقدونس: 'Parsley',
  ليمون: 'Lemon',
  برتقال: 'Orange',
  تفاح: 'Apple',
  موز: 'Banana',
  مانجو: 'Mango',
  عنب: 'Grapes',
  بطيخ: 'Watermelon',
  فراولة: 'Strawberry',
  خوخ: 'Peach',
  كمثرى: 'Pear',
  تمر: 'Dates',
  بلح: 'Dates',
  عسل: 'Honey',
  شاي: 'Tea',
  قهوة: 'Coffee',
  عصير: 'Juice',
  مياه: 'Water',
  ماء: 'Water',
  كولا: 'Cola',
  مشروب: 'Drink',
  بيتزا: 'Pizza',
  برجر: 'Burger',
  ساندويتش: 'Sandwich',
  شاورما: 'Shawarma',
  طعمية: 'Falafel',
  فول: 'Fava Beans',
  عدس: 'Lentils',
  حمص: 'Chickpeas',
  محشي: 'Stuffed',
  مشويات: 'Grill',
  مشوي: 'Grilled',
  مشوية: 'Grilled',
  مقلي: 'Fried',
  مقلية: 'Fried',
  محمر: 'Fried',
  محمرة: 'Fried',
  مسلوق: 'Boiled',
  مطبوخ: 'Cooked',
  طازج: 'Fresh',
  طازجة: 'Fresh',
  بلدي: 'Local',
  فاخر: 'Premium',
  فاخرة: 'Premium',
  طبيعي: 'Natural',
  طبيعية: 'Natural',
  عضوي: 'Organic',
  مجمد: 'Frozen',
  مجمدة: 'Frozen',
  معلب: 'Canned',
  معلبة: 'Canned',
  حلو: 'Sweet',
  حلوة: 'Sweet',
  سادة: 'Plain',
  بالشوكولاتة: 'Chocolate',
  شوكولاتة: 'Chocolate',
  فانيليا: 'Vanilla',
  كراميل: 'Caramel',
  كنافة: 'Kunafa',
  بسبوسة: 'Basbousa',
  بقلاوة: 'Baklava',
  جلاش: 'Gollash (filo pastry)',
  كيك: 'Cake',
  تورتة: 'Cake',
  بسكويت: 'Biscuit',
  كوكيز: 'Cookies',
  آيس: 'Ice',
  كريم: 'Cream',
  سلطة: 'Salad',
  شوربة: 'Soup',
  طحينة: 'Tahini',
  مخلل: 'Pickles',
  زيتون: 'Olives',
  مكسرات: 'Nuts',
  لوز: 'Almonds',
  كاجو: 'Cashew',
  فستق: 'Pistachio',
  سمسم: 'Sesame',
  // ملابس وعناية
  تيشيرت: 'T-Shirt',
  قميص: 'Shirt',
  بنطلون: 'Pants',
  فستان: 'Dress',
  عباية: 'Abaya',
  حجاب: 'Hijab',
  طرحة: 'Scarf',
  جاكيت: 'Jacket',
  معطف: 'Coat',
  بلوفر: 'Sweater',
  شورت: 'Shorts',
  جيبة: 'Skirt',
  حذاء: 'Shoes',
  كوتشي: 'Sneakers',
  صندل: 'Sandals',
  شبشب: 'Slippers',
  شنطة: 'Bag',
  محفظة: 'Wallet',
  حزام: 'Belt',
  ساعة: 'Watch',
  نظارة: 'Glasses',
  خاتم: 'Ring',
  سلسلة: 'Necklace',
  عطر: 'Perfume',
  برفان: 'Perfume',
  شامبو: 'Shampoo',
  صابون: 'Soap',
  مرطب: 'Moisturizer',
  واقي: 'Protector',
  مكياج: 'Makeup',
  أحمر: 'Red',
  أسود: 'Black',
  أبيض: 'White',
  أزرق: 'Blue',
  أخضر: 'Green',
  أصفر: 'Yellow',
  وردي: 'Pink',
  بني: 'Brown',
  رمادي: 'Gray',
  قطن: 'Cotton',
  جلد: 'Leather',
  صوف: 'Wool',
  حرير: 'Silk',
  رجالي: 'Men',
  حريمي: 'Women',
  نسائي: 'Women',
  أطفال: 'Kids',
  بناتي: 'Girls',
  ولادي: 'Boys',
  كبير: 'Large',
  صغير: 'Small',
  متوسط: 'Medium',
  طويل: 'Long',
  قصير: 'Short',
  جديد: 'New',
  جديدة: 'New',
  مستعمل: 'Used',
  مستعملة: 'Used',
  // إلكترونيات وأجهزة
  موبايل: 'Mobile',
  هاتف: 'Phone',
  تليفون: 'Phone',
  لابتوب: 'Laptop',
  كمبيوتر: 'Computer',
  شاشة: 'Screen',
  تلفزيون: 'TV',
  سماعات: 'Headphones',
  سماعة: 'Headphone',
  شاحن: 'Charger',
  كابل: 'Cable',
  بطارية: 'Battery',
  ثلاجة: 'Refrigerator',
  غسالة: 'Washing Machine',
  تكييف: 'Air Conditioner',
  مروحة: 'Fan',
  سخان: 'Heater',
  بوتاجاز: 'Stove',
  فرن: 'Oven',
  ميكروويف: 'Microwave',
  خلاط: 'Blender',
  مكواة: 'Iron',
  مكنسة: 'Vacuum',
  لمبة: 'Lamp',
  كشاف: 'Flashlight',
  راوتر: 'Router',
  طابعة: 'Printer',
  كاميرا: 'Camera',
  ذاكرة: 'Memory',
  لوحة: 'Board',
  // صحة
  دواء: 'Medicine',
  فيتامين: 'Vitamin',
  مسكن: 'Painkiller',
  تحليل: 'Test',
  تحاليل: 'Tests',
  أشعة: 'X-Ray',
  دكتور: 'Doctor',
  طبيب: 'Doctor',
  عيادة: 'Clinic',
  صيدلية: 'Pharmacy',
  مستشفى: 'Hospital',
  أسنان: 'Dental',
  عيون: 'Eye',
  جلدية: 'Dermatology',
  أطفال_تخصص: 'Pediatrics',
  باطنة: 'Internal Medicine',
  عظام: 'Orthopedics',
  // عقارات وسيارات ووظائف وخدمات
  شقة: 'Apartment',
  فيلا: 'Villa',
  أرض: 'Land',
  محل: 'Shop',
  مكتب: 'Office',
  مخزن: 'Warehouse',
  غرفة: 'Room',
  غرف: 'Rooms',
  حمام: 'Bathroom',
  مطبخ: 'Kitchen',
  بلكونة: 'Balcony',
  للبيع: 'for Sale',
  للإيجار: 'for Rent',
  إيجار: 'Rent',
  بيع: 'Sale',
  سيارة: 'Car',
  عربية: 'Car',
  موتوسيكل: 'Motorcycle',
  دراجة: 'Bicycle',
  تأجير: 'Rental',
  صيانة: 'Maintenance',
  غسيل: 'Wash',
  إصلاح: 'Repair',
  وظيفة: 'Job',
  وظائف: 'Jobs',
  مطلوب: 'Wanted',
  موظف: 'Employee',
  موظفة: 'Employee',
  عامل: 'Worker',
  سائق: 'Driver',
  مندوب: 'Courier',
  محاسب: 'Accountant',
  مهندس: 'Engineer',
  مدرس: 'Teacher',
  ممرض: 'Nurse',
  راتب: 'Salary',
  خبرة: 'Experience',
  دوام: 'Shift',
  عمل: 'Work',
  خدمة: 'Service',
  خدمات: 'Services',
  تنظيف: 'Cleaning',
  نقل: 'Moving',
  توصيل: 'Delivery',
  شحن: 'Shipping',
  حجز: 'Booking',
  ملعب: 'Field',
  قاعة: 'Hall',
  فرح: 'Wedding',
  أفراح: 'Weddings',
  تصوير: 'Photography',
  دروس: 'Lessons',
  كورس: 'Course',
  تعليم: 'Education',
  تدريب: 'Training',
  // عام
  عروض: 'Offers',
  خصم: 'Discount',
  تخفيض: 'Discount',
  سعر: 'Price',
  مجاني: 'Free',
  مجانا: 'Free',
  توصيل_سريع: 'Fast Delivery',
  سريع: 'Fast',
  سريعة: 'Fast',
  جودة: 'Quality',
  عالية: 'High',
  أفضل: 'Best',
  أحسن: 'Best',
  ممتاز: 'Excellent',
  رائع: 'Great',
  كيلو: 'Kilo',
  جرام: 'Gram',
  لتر: 'Liter',
  متر: 'Meter',
  قطعة: 'Piece',
  عبوة: 'Pack',
  علبة: 'Box',
  كرتونة: 'Carton',
  يوم: 'Day',
  شهر: 'Month',
  سنة: 'Year',
  ساعة_وقت: 'Hour',
  من: 'from',
  إلى: 'to',
  في: 'in',
  على: 'on',
  مع: 'with',
  و: 'and',
  أو: 'or',
  بدون: 'without',
  عند: 'at',
  قبل: 'before',
  بعد: 'after',
  كل: 'every',
  جميع: 'all',
  هذا: 'this',
  هذه: 'this',
  منتج: 'Product',
  منتجات: 'Products',
  قسم: 'Section',
  نشاط: 'Business',
  شركة: 'Company',
  مطعم: 'Restaurant',
  كافيه: 'Cafe',
  سوبر: 'Super',
  ماركت: 'Market',
  مول: 'Mall',
  سوق: 'Market',
  مركز: 'Center',
  مدينة: 'City',
  قرية: 'Village',
  منطقة: 'Area',
  شارع: 'Street',
  طريق: 'Road',
  حي: 'District',
  منزل: 'Home',
  بيت: 'House',
  حديقة: 'Garden',
  مدرسة: 'School',
  جامعة: 'University',
  مسجد: 'Mosque',
  كنيسة: 'Church',
  بنك: 'Bank',
  مكتبة: 'Library',
  صالون: 'Salon',
  حلاق: 'Barber',
  كوافير: 'Hairdresser',
  خياط: 'Tailor',
  نجار: 'Carpenter',
  سباك: 'Plumber',
  كهربائي: 'Electrician',
  دهان: 'Painter',
  حداد: 'Blacksmith',
  // إشعارات/أخطاء نظام (EN residue 2026-12-15)
  تم: 'Done',
  إشعار: 'Notification',
  إشعارات: 'Notifications',
  طلب: 'Order',
  طلبات: 'Orders',
  حجوزات: 'Bookings',
  تأكيد: 'Confirmation',
  مؤكد: 'Confirmed',
  إلغاء: 'Cancellation',
  ملغي: 'Cancelled',
  رفض: 'Rejection',
  مرفوض: 'Rejected',
  قبول: 'Acceptance',
  مقبول: 'Accepted',
  اعتماد: 'Approval',
  معتمد: 'Approved',
  دفع: 'Payment',
  مدفوع: 'Paid',
  استرداد: 'Refund',
  إيصال: 'Receipt',
  مبلغ: 'Amount',
  جنيه: 'EGP',
  عمولة: 'Commission',
  اشتراك: 'Subscription',
  مستحقات: 'Dues',
  مندوب_توصيل: 'Courier',
  مهمة: 'Task',
  مهام: 'Tasks',
  تذكرة: 'Ticket',
  بلاغ: 'Report',
  إعلان: 'Ad',
  إعلانات: 'Ads',
  صلاحية: 'Permission',
  صلاحيات: 'Permissions',
  فريق: 'Team',
  حساب: 'Account',
  حسابك: 'Your account',
  كلمة: 'Word',
  المرور: 'Password',
  تسجيل: 'Registration',
  دخول: 'Sign-in',
  خروج: 'Sign-out',
  جلسة: 'Session',
  خطأ: 'Error',
  صحيح: 'Valid',
  غير: 'Not',
  موجود: 'Found',
  متاح: 'Available',
  منصة: 'Platform',
  إدارة: 'Management',
  مالك: 'Owner',
  عميل: 'Customer',
  تاجر: 'Vendor',
  نشاطك: 'Your business',
  طلبك: 'Your order',
  حجزك: 'Your booking',
  حاول: 'Try',
  مرة: 'Time',
  أخرى: 'Again',
  // R3 EN residue: units + seed/estate vocabulary
  كجم: 'kg',
  جم: 'g',
  مل: 'ml',
  م٢: 'm²',
  'م²': 'm²',
  سم: 'cm',
  ريش: 'chops',
  فحم: 'charcoal',
  سلطات: 'salads',
  جبن: 'cheese',
  عكاوي: 'Akkawi',
  قطر: 'diameter',
  شربات: 'syrup',
  خفيف: 'light',
  خفيفة: 'light',
  نقي: 'pure',
  نقية: 'pure',
  طهي: 'cooking',
  قلي: 'frying',
  عصرية: 'modern',
  عصري: 'modern',
  مقاسات: 'sizes',
  مقاس: 'size',
  لاسلكية: 'wireless',
  لاسلكي: 'wireless',
  عزل: 'isolation',
  ضوضاء: 'noise',
  صالة: 'living room',
  تشطيب: 'finishing',
  لوكس: 'lux',
  ثالث: 'third',
  قريبة: 'close',
  قريب: 'close',
  مدارس: 'schools',
  معلن: 'advertiser',
  تجريبي: 'demo',
  ترحيبي: 'welcome',
  أول: 'first',
  أزياء: 'fashion',
  موبايلات: 'mobiles',
  خير: 'khair',
  نور: 'nour',
  نصر: 'nasr',
  بلد: 'town',
  وسط: 'center',
  كبيرة: 'large',
  وجبة: 'meal',
  وجبات: 'meals',
  قصة: 'cut',
  أبو: 'Abu',
  أحمد: 'Ahmed',
  غذائية: 'food',
  غذائي: 'food',
  لحظات: 'Moments',
  انتظر: 'Wait',
  راجع: 'Review',
  البيانات: 'Data',
  بيانات: 'Data',
  صفحة: 'Page',
  حدث: 'Occurred',
  داخلي: 'Internal',
  خادم: 'Server',
  مشغولة: 'Busy',
  الآن: 'Now',
  دلوقتي: 'Now',
  لازم: 'Must',
  أولا: 'First',
  أولًا: 'First',
  // أفعال شائعة في الإشعارات
  استلم: 'Received',
  وصل: 'Arrived',
  أرسل: 'Sent',
  تم_إرسال: 'Sent',
  حدث_تغيير: 'Changed',
  تغير: 'Changed',
  تغيّر: 'Changed',
  انتهى: 'Ended',
  بدأ: 'Started',
  جاري: 'In progress',
  قيد: 'Under',
  مراجعة: 'Review',
  تنفيذ: 'Execution',
  تسليم: 'Delivery',
  استلام: 'Pickup',
  // تغطية أوسع (أحمد 2026-12-17: مش عاوزين فشل في الترجمة)
  داخل: 'Inside',
  قرى: 'Villages',
  بكر: 'Virgin',
  إنتاج: 'Production',
  طويلة: 'Long',
  تدوم: 'Lasts',
  سباكة: 'Plumbing',
  كهرباء: 'Electricity',
  نفس: 'Same',
  ضمان: 'Warranty',
  هيل: 'Cardamom',
  اسم: 'Name',
  غريب: 'Unusual',
  جدا: 'Very',
  سنتين: 'Two Years',
  اليوم: 'Today',
  بالقرب: 'Near',
  بجوار: 'Next to',
  أمام: 'In front of',
  خلف: 'Behind',
  متوفر: 'Available',
  مستورد: 'Imported',
  أصلي: 'Original',
  مضمون: 'Guaranteed',
  سهل: 'Easy',
  آمن: 'Safe',
  صحي: 'Healthy',
  لذيذ: 'Delicious',
  شهي: 'Delicious',
  مغذي: 'Nutritious',
  ثقيل: 'Heavy',
  واسع: 'Spacious',
  واسعة: 'Spacious',
  مشمس: 'Sunny',
  مشمسة: 'Sunny',
  هادئ: 'Quiet',
  هادئة: 'Quiet',
  مفروش: 'Furnished',
  مفروشة: 'Furnished',
  شمال: 'North',
  جنوب: 'South',
  شرق: 'East',
  غرب: 'West',
  واحد: 'One',
  اثنين: 'Two',
  ثلاثة: 'Three',
  أربعة: 'Four',
  خمسة: 'Five',
  ستة: 'Six',
  سبعة: 'Seven',
  ثمانية: 'Eight',
  تسعة: 'Nine',
  عشرة: 'Ten',
  مائة: 'Hundred',
  ألف: 'Thousand',
  مليون: 'Million',
  اطلب: 'Order',
  احجز: 'Book',
  محدودة: 'Limited',
  مصرية: 'Egyptian',
  مصري: 'Egyptian',
  تجربة: 'Experience',
  نظيف: 'Clean',
  نظيفة: 'Clean',
  مرتب: 'Tidy',
  جميل: 'Beautiful',
  جميلة: 'Beautiful',
  مريح: 'Comfortable',
  مريحة: 'Comfortable',
  قوي: 'Strong',
  قوية: 'Strong',
  خفيفة_وزن: 'Lightweight',
  ضد: 'Against',
  مقاوم: 'Resistant',
  قابل: 'Suitable',
  شحن_مجاني: 'Free Shipping',
  استبدال: 'Exchange',
  إرجاع: 'Return',
  مقاسات_متعددة: 'Multiple Sizes',
  // i18n-extra P1-1: نفي/سلامة — لا تُنطق صوتيًا أبدًا
  لا: 'not',
  لم: 'not',
  لن: 'will not',
  ممنوع: 'not allowed',
  محظور: 'prohibited',
  خالي: 'free',
  يحتوي: 'contains',
  حساسية: 'allergy',
  حمل: 'pregnancy',
  حامل: 'pregnant',
  يؤخذ: 'be taken',
  مرضى: 'patients',
  مريض: 'patient',
  جلوتين: 'gluten',
  عظم: 'bone',
  جمعة: 'Friday',
  تحذير: 'warning',
  مخفي: 'hidden',
  أدوية: 'medicines',
  فول_سوداني: 'peanuts',
  أثناء: 'during',
  أيام: 'days',
  اكتب: 'enter',
  أكبر: 'greater than',
  صفر: 'zero',
  // ADV5 catalog P1-2: dosage/safety dictionary expansion.
  ساعات: 'hours',
  أقراص: 'tablets',
  كبسولة: 'capsule',
  كبسولات: 'capsules',
  جرعة: 'dose',
  جرعات: 'doses',
  يصلح: 'suitable',
  حوامل: 'pregnant women',
  رضاعة: 'breastfeeding',
  مرضعة: 'breastfeeding mother',
  كلى: 'kidney',
  كبد: 'liver',
  ضغط: 'blood pressure',
  يوميا: 'daily',
  يوميًا: 'daily',
  مرتين: 'twice',
  مرات: 'times',
  صيدلي: 'pharmacist',
  وصفة: 'prescription',
  روشتة: 'prescription',
  ملعقة: 'spoon',
  قطرة: 'drop',
  نقاط: 'drops',
  مرهم: 'ointment',
  حقنة: 'injection',
  بخاخ: 'inhaler',
  تحميلة: 'suppository',
  لاصقة: 'patch',
  مطهر: 'antiseptic',
  انتهاء: 'expiry',
  شهور: 'months',
  أشهر: 'months',
  يستخدم: 'use',
  استخدام: 'use',
  يحفظ: 'keep',
  تخزين: 'storage',
  حرارة: 'temperature',
  متناول: 'reach',
  بعيدا: 'away',
  متناولة: 'reach',
  تناوله: 'taking it',
  يتناول: 'take',
  تناول: 'take',
  فوار: 'effervescent',
  علاج: 'treatment',
  ألم: 'pain',
  صداع: 'headache',
  حمي: 'fever',
  حمى: 'fever',
  سعال: 'cough',
  كحة: 'cough',
  برد: 'cold',
  إنفلونزا: 'flu',
  التهاب: 'inflammation',
  عدوى: 'infection',
  بكتيريا: 'bacteria',
  فيروس: 'virus',
};

function normKey(s: string): string {
  return s
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .trim();
}

const WORDS_NORM = new Map<string, string>();
for (const [ar, en] of Object.entries(WORDS)) WORDS_NORM.set(normKey(ar), en);
const PHRASES_NORM = PHRASES.map(
  ([ar, en]) => [normKey(ar), en] as [string, string],
).sort((a, b) => b[0].length - a[0].length);
const EN_TO_AR = new Map<string, string>();
for (const [ar, en] of [...PHRASES, ...Object.entries(WORDS)]) {
  const k = en.toLowerCase();
  if (!EN_TO_AR.has(k)) EN_TO_AR.set(k, ar.replace(/_.*$/, ''));
}
const EN_PHRASES = [...EN_TO_AR.entries()]
  .filter(([en]) => en.includes(' '))
  .sort((a, b) => b[0].length - a[0].length);
// i18n-extra P1-1: عكس EN->AR لا يختار أول فائز أعمى (cream كانت
// «قشطة» من ترتيب القاموس) والنفي لا يضيع (no/not/free-from).
const EN_TO_AR_OVERRIDES: Record<string, string> = {
  cream: 'كريم',
  'whipped cream': 'كريمة مخفوقة',
  no: 'لا',
  not: 'لا',
  never: 'أبدًا',
  'do not take': 'لا يؤخذ',
  'do not': 'لا',
  'free from': 'خالٍ من',
  'free of': 'خالٍ من',
  // i18n8 P1-2: allergen/substance nouns so «X free» never falls
  // back to «مجاني» (free of charge) for want of the noun.
  lactose: 'اللاكتوز',
  dairy: 'منتجات الألبان',
  soy: 'الصويا',
  wheat: 'القمح',
  egg: 'البيض',
  eggs: 'البيض',
  nut: 'المكسرات',
  salt: 'الملح',
  fat: 'الدهون',
  caffeine: 'الكافيين',
  alcohol: 'الكحول',
  preservatives: 'المواد الحافظة',
  cholesterol: 'الكوليسترول',
  calories: 'السعرات الحرارية',
  sugar: 'السكر',
  activity: 'النشاط',
  activities: 'الأنشطة',
  gluten: 'الجلوتين',
  pregnancy: 'الحمل',
  during: 'أثناء',
  take: 'يأخذ',
  nuts: 'مكسرات',
  allergy: 'حساسية',
  warning: 'تحذير',
  // ADV5 catalog P1-2: EN safety/dosage/expiry vocabulary.
  'best before': 'يفضل استخدامه قبل',
  best: 'الأفضل',
  before: 'قبل',
  after: 'بعد',
  months: 'شهور',
  month: 'شهر',
  production: 'الإنتاج',
  expiry: 'انتهاء الصلاحية',
  expires: 'تنتهي صلاحيته',
  expire: 'تنتهي صلاحيته',
  dosage: 'الجرعة',
  dose: 'جرعة',
  tablet: 'قرص',
  tablets: 'أقراص',
  capsule: 'كبسولة',
  capsules: 'كبسولات',
  hours: 'ساعات',
  hour: 'ساعة',
  daily: 'يوميًا',
  twice: 'مرتين',
  once: 'مرة واحدة',
  meals: 'الأكل',
  meal: 'وجبة',
  pregnant: 'حامل',
  'pregnant women': 'حوامل',
  breastfeeding: 'الرضاعة',
  allergic: 'يعاني من حساسية',
  'allergic to': 'يعاني من حساسية من',
  children: 'الأطفال',
  child: 'طفل',
  kidney: 'الكلى',
  liver: 'الكبد',
  consult: 'استشارة',
  doctor: 'الطبيب',
  prescription: 'وصفة طبية',
  caution: 'تنبيه',
  keep: 'يحفظ',
  reach: 'متناول',
  storage: 'التخزين',
  temperature: 'الحرارة',
  suitable: 'يصلح',
  from: 'من',
  of: 'من',
  every: 'كل',
  use: 'يستخدم',
  used: 'مستعمل',
  'used car': 'سيارة مستعملة',
  pharmacist: 'الصيدلي',
  pharmacy: 'الصيدلية',
};
for (const [en, ar] of Object.entries(EN_TO_AR_OVERRIDES)) EN_TO_AR.set(en, ar);
EN_PHRASES.length = 0;
EN_PHRASES.push(
  ...[...EN_TO_AR.entries()]
    .filter(([en]) => en.includes(' '))
    .sort((a, b) => b[0].length - a[0].length),
);
export const CONTENT_I18N_DICT_VERSION = '2026-12-21-coverage-2';
/** Coverage TR-P2-4: expansion-center translation freeze is real.
 *  The freeze service flips this cache (and the subscriber refreshes
 *  it from app_config on every save); while frozen, applyContentI18n
 *  generates nothing new — originals/manual text stay exactly as
 *  written and display falls back to original + language label. */
let translationFrozenCache = false;
export function setTranslationFrozenCache(frozen: boolean): void {
  translationFrozenCache = frozen === true;
}
export function translationFrozen(): boolean {
  return translationFrozenCache;
}
/** P2-2: حروف تحكم خانات الترجمة الداخلية لا تدخل من المحتوى. */
export function sanitizeContentText(text?: string | null): string {
  return String(text ?? '').replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    '',
  );
}

const CHAR_EN: Record<string, string> = {
  ا: 'a',
  أ: 'a',
  إ: 'i',
  آ: 'a',
  ب: 'b',
  ت: 't',
  ث: 'th',
  ج: 'j',
  ح: 'h',
  خ: 'kh',
  د: 'd',
  ذ: 'z',
  ر: 'r',
  ز: 'z',
  س: 's',
  ش: 'sh',
  ص: 's',
  ض: 'd',
  ط: 't',
  ظ: 'z',
  ع: "'",
  غ: 'gh',
  ف: 'f',
  ق: 'q',
  ك: 'k',
  ل: 'l',
  م: 'm',
  ن: 'n',
  ه: 'h',
  ة: 'a',
  و: 'w',
  ؤ: 'w',
  ي: 'y',
  ى: 'a',
  ئ: 'y',
  ء: "'",
  'َ': 'a',
  'ُ': 'u',
  'ِ': 'i',
  'ْ': '',
  'ً': 'an',
  'ٌ': 'un',
  'ٍ': 'in',
  ـ: '',
};

/** نطق كلمة عربية بحروف لاتينية (أسماء/ماركات — لا ترجمة معنى). */
export function transliterateArWord(word: string): string {
  let w = word.trim();
  if (!w || !/[؀-ۿ]/.test(w)) return w;
  let prefix = '';
  if (w.startsWith('ال') && w.length > 3) {
    prefix = 'Al-';
    w = w.slice(2);
  } else if (w.startsWith('وال') && w.length > 4) {
    prefix = 'Wal-';
    w = w.slice(3);
  }
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    if (ch === 'ّ') {
      if (out) out += out[out.length - 1];
      continue;
    }
    if (ch === 'ي' && w[i + 1] === 'ة' && i === w.length - 2) {
      out += 'ya';
      i++;
      continue;
    }
    out += CHAR_EN[ch] ?? ch;
  }
  out = out.replace(/''/g, "'").replace(/^'+/, '').replace(/'+$/, '');
  if (!out) return prefix.replace(/-$/, '');
  return prefix + out.charAt(0).toUpperCase() + out.slice(1);
}

export function detectContentLang(text?: string | null): 'ar' | 'en' | 'none' {
  const s = String(text ?? '');
  // Depths translation P2-3: word-based, brand-aware. A Latin brand
  // token (Capitalised/CamelCase/ALL-CAPS, e.g. «Nivea كريم مرطب»)
  // is not an English sentence — letter-majority misread short
  // mixed names. Count Arabic words vs ordinary Latin words.
  const arWords = (s.match(/[\u0621-\u064A\u0671-\u06D3]+/g) ?? []).length;
  const latinWords = (s.match(/[A-Za-z]+/g) ?? []).filter(
    (w) =>
      !/^[A-Z][a-z]+$/.test(w) &&
      !/^[A-Z]{2,}$/.test(w) &&
      !/^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(w),
  ).length;
  if (!arWords && !latinWords) {
    // Only brand tokens / digits: no sentence language.
    return /[A-Za-z]/.test(s) ? 'en' : 'none';
  }
  if (arWords && !latinWords) return 'ar';
  if (latinWords && !arWords) return 'en';
  return arWords >= latinWords ? 'ar' : 'en';
}

/** أرقام عربية مشرقية -> غربية (القيمة نفسها، الشكل بس). */
function westernDigits(s: string): string {
  return s
    .replace(/٪\s*([\d٠-٩۰-۹]+(?:[٫.][\d٠-٩۰-۹]+)?)/g, '$1%')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/٪/g, '%')
    .replace(/٫/g, '.')
    .replace(/٬/g, ',');
}

/**
 * properNameOnly follow-up: a hyphen/underscore/dot compound of
 * Arabic words («كريم-مرطب», «كريم_مرطب», «كريم.مرطب») is its
 * parts joined, exactly as the quality gate already tokenised
 * the hyphen form — gate and translator must agree, or a
 * «complete» verdict stored transliteration gibberish
 * (Krym-mrtb) as the English twin. Separators between two
 * numbers (ranges/decimals) and inside protected units
 * (URL/email/#hashtag/@mention, already slotted by callers)
 * are untouched: at least one side must be an Arabic letter.
 */
function splitArCompounds(s: string): string {
  return s
    .replace(
      /([\u0600-\u06FF])[-_]+(?=[\u0600-\u06FF0-9٠-٩])/g,
      '$1 ',
    )
    .replace(/([0-9٠-٩])[-_]+(?=[\u0600-\u06FF])/g, '$1 ')
    .replace(/([\u0600-\u06FF])\.(?=[\u0600-\u06FF])/g, '$1 ');
}

export function translateArToEn(text?: string | null): string {
  const src = sanitizeContentText(text).trim();
  if (!src) return '';
  if (!/[؀-ۿ]/.test(src)) return src;
  // حماية الماركات/الكلمات اللاتينية بحروفها الأصلية (iPhone لا
  // تبقى iphone) قبل التطبيع اللي بيصغّر الحروف.
  const latinSlots: string[] = [];
  const protect = (m: string) => {
    const idx = latinSlots.length;
    latinSlots.push(m);
    return `\u0003${idx}\u0004`;
  };
  // P2-3: رابط/بريد/هاشتاج/@mention/رقم هاتف وحدة واحدة لا تتكسر ولا
  // تتغير أرقامها العربية الشكل.
  const protectedSrc = splitArCompounds(
    src
      .replace(
        /https?:\/\/\S+|www\.\S+|[^\s@]+@[^\s@]+\.[^\s@]+|#[^\s#]+|@[^\s@]+/g,
        protect,
      )
      .replace(/[٠-٩]{10,}/g, protect)
      .replace(/([\u0600-\u06FF])\/([\u0600-\u06FF])/g, '$1 / $2'),
  ).replace(/[A-Za-z][A-Za-z0-9+.-]*/g, protect);
  // عبارات أولًا على النص المطبع، مع الحفاظ على الفواصل والأرقام.
  let work = ` ${normKey(protectedSrc)} `;
  const slots: string[] = [];
  for (const [ar, en] of PHRASES_NORM) {
    const needle = ` ${ar} `;
    while (work.includes(needle)) {
      const idx = slots.length;
      slots.push(en);
      work = work.replace(needle, ` ${SLOT_A}${idx}${SLOT_B} `);
    }
  }
  const toks = work.trim().split(/\s+/);
  const out = toks
    .map((tok, ti) => {
      const m = tok.match(SLOT_AB_RE);
      if (m)
        return slots[Number(m[1])] + m[2].replace(/،/g, ',').replace(/؟/g, '?');
      // فصل علامات الترقيم عن الكلمة
      const pm = tok.match(/^([("«]*)(.*?)([)"».,،:;!?؟\-/]*)$/);
      const lead = pm?.[1] ?? '';
      const core = pm?.[2] ?? tok;
      const trail = (pm?.[3] ?? '').replace(/،/g, ',').replace(/؟/g, '?');
      if (!core) return lead + trail;
      if (core.includes(SLOT_C)) return lead + core + trail;
      if (!/[؀-ۿ]/.test(core)) return lead + westernDigits(core) + trail;
      // R3: number glued to a unit («120م», «5كجم») keeps its value.
      const glued = core.match(/^([\d٠-٩]+)(م²|م٢|كجم|جم|مل|سم|م|لتر|كيلو)$/);
      if (glued) {
        const unit = {
          م: 'm',
          'م²': 'm²',
          م٢: 'm²',
          كجم: 'kg',
          جم: 'g',
          مل: 'ml',
          سم: 'cm',
          لتر: 'liter',
          كيلو: 'kilo',
        }[glued[2]];
        return lead + westernDigits(glued[1]) + ' ' + unit + trail;
      }
      // «30 ساعة» is hours, not a wrist watch (ساعة يد stays a phrase).
      if (
        normKey(core) === 'ساعه' &&
        ((ti > 0 && /^[\d٠-٩]/.test(toks[ti - 1])) ||
          /^(واحده|واحد|نصف|ربع|الا|إلا)$/.test(normKey(toks[ti + 1] ?? '')))
      ) {
        const prevNum = Number(
          westernDigits(toks[ti - 1] ?? '').replace(/[^\d.]/g, ''),
        );
        return lead + (prevNum > 1 ? 'hours' : 'hour') + trail;
      }
      const bare =
        core.startsWith('ال') && core.length > 3 ? core.slice(2) : core;
      const hit =
        WORDS_NORM.get(normKey(core)) ?? WORDS_NORM.get(normKey(bare));
      if (hit) return lead + hit + trail;
      // «بالـ/للـ/والـ» + كلمة معروفة (والباقي قد يحمل «ال» بنفسه)
      const pref = core.match(/^(بال|لل|وال|فال)(.+)$/);
      if (pref) {
        const rest =
          pref[2].startsWith('ال') && pref[2].length > 3
            ? pref[2].slice(2)
            : pref[2];
        const h2 =
          WORDS_NORM.get(normKey(pref[2])) ?? WORDS_NORM.get(normKey(rest));
        if (h2) return lead + h2 + trail;
      }
      // R3: conjunction و glued to a known word («وكفتة وريش وسلطات»)
      // and ب/ل glued to a known word («بقصّة», «للطهي» via لل above).
      if (core.length > 2 && core.startsWith('و')) {
        const rest = core.slice(1);
        const restBare =
          rest.startsWith('ال') && rest.length > 3 ? rest.slice(2) : rest;
        const h3 =
          WORDS_NORM.get(normKey(rest)) ?? WORDS_NORM.get(normKey(restBare));
        if (h3) return lead + 'and ' + h3 + trail;
      }
      if (core.length > 2 && (core.startsWith('ب') || core.startsWith('ل'))) {
        const rest = core.slice(1);
        const restBare =
          rest.startsWith('ال') && rest.length > 3 ? rest.slice(2) : rest;
        const h4 =
          WORDS_NORM.get(normKey(rest)) ?? WORDS_NORM.get(normKey(restBare));
        if (h4)
          return lead + (core.startsWith('ب') ? 'with ' : 'for ') + h4 + trail;
      }
      return lead + transliterateArWord(core) + trail;
    })
    .join(' ');
  return westernDigits(out)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SLOT_CD_RE, (_m, i) => latinSlots[Number(i)] ?? '');
}

export function translateEnToAr(text?: string | null): string {
  const rawSrc = sanitizeContentText(text).trim();
  // P1-1: «gluten free» = خالٍ من الجلوتين، لا «مجاني».
  const src = rawSrc
    .replace(
      /\b([A-Za-z]+)\s+and\s+([A-Za-z]+)[-\s_]free(?![A-Za-z])/gi,
      (m, a: string, b: string) => {
        const arA = EN_TO_AR.get(a.toLowerCase());
        const arB = EN_TO_AR.get(b.toLowerCase());
        return arA && arB ? `خالٍ من ${arA} و${arB}` : m;
      },
    )
    .replace(/\b([A-Za-z]+)[-\s_]free(?![A-Za-z])/gi, (m, w: string) => {
      const ar = EN_TO_AR.get(w.toLowerCase());
      return ar ? `خالٍ من ${ar}` : m;
    })
    .replace(/\bfree\s+(?:of|from)\s+([A-Za-z]+)\b/gi, (m, w: string) => {
      const ar = EN_TO_AR.get(w.toLowerCase());
      return ar ? `خالٍ من ${ar}` : m;
    });
  if (!src) return '';
  if (!/[A-Za-z]/.test(src)) return src;
  // نص مخلوط: الكلمات العربية تفضل كما هي لا تُعاد ترجمتها/تتكسر.
  const arabicSlots: string[] = [];
  const protectAr = (m: string) => {
    const idx = arabicSlots.length;
    arabicSlots.push(m);
    return `\u0003${idx}\u0004`;
  };
  const protectedSrc = src
    .replace(
      /https?:\/\/\S+|www\.\S+|[^\s@]+@[^\s@]+\.[^\s@]+|#[^\s#]+|@[^\s@]+/g,
      protectAr,
    )
    .replace(/[\u0600-\u06FF]+/g, protectAr);
  let work = ` ${protectedSrc.toLowerCase()} `;
  const slots: string[] = [];
  for (const [en, ar] of EN_PHRASES) {
    const needle = ` ${en} `;
    while (work.includes(needle)) {
      const idx = slots.length;
      slots.push(ar);
      work = work.replace(needle, ` ${SLOT_A}${idx}${SLOT_B} `);
    }
  }
  const out = work
    .trim()
    .split(/\s+/)
    .map((tok) => {
      const m = tok.match(SLOT_AB_EN_RE);
      if (m) return slots[Number(m[1])] + m[2];
      const pm = tok.match(/^([("]*)(.*?)([)".,:;!?\-/]*)$/);
      const lead = pm?.[1] ?? '';
      const core = pm?.[2] ?? tok;
      const trail = pm?.[3] ?? '';
      if (!core) return lead + trail;
      if (core.includes(SLOT_C)) return lead + core + trail;
      // properNameOnly follow-up: a hyphen/underscore/dot
      // compound («fresh-cream», «fresh_cream», «Coca_Cola»,
      // «O'Brien-cream») translates part by part, exactly as
      // the gate tokenises it — known parts become Arabic,
      // brand/unknown parts stay verbatim in their original
      // case, separators are preserved. A compound that is a
      // known phrase spaced («whipped-cream») takes the phrase.
      if (/[A-Za-z0-9][-_.][A-Za-z0-9]/.test(core)) {
        const origTok = src
          .split(/\s+/)
          .find(
            (w) =>
              w.replace(/[^A-Za-z0-9]/g, '').toLowerCase() ===
              core.replace(/[^A-Za-z0-9]/g, '').toLowerCase(),
          );
        const origCore = origTok
          ? origTok.replace(/^[("]+|[)".,:;!?\-/]+$/g, '')
          : core;
        const parts = core.split(/([-_.]+)/);
        const origParts = origCore.split(/([-_.]+)/);
        const words = parts.filter((p) => !/^[-_.]+$/.test(p));
        const phrase =
          words.length > 1
            ? EN_TO_AR.get(words.join(' ').toLowerCase())
            : undefined;
        if (phrase) return lead + phrase + trail;
        const rendered = parts
          .map((part, i) => {
            if (/^[-_.]+$/.test(part) || !/[A-Za-z]/.test(part)) return part;
            const partHit = EN_TO_AR.get(part.toLowerCase());
            if (partHit) return partHit;
            const barePart = part.replace(/'s$/i, '');
            const bareHit =
              barePart !== part
                ? EN_TO_AR.get(barePart.toLowerCase())
                : undefined;
            if (bareHit) return bareHit;
            return origParts[i] ?? part;
          })
          .join('');
        return lead + rendered + trail;
      }
      const hit = EN_TO_AR.get(core.toLowerCase());
      // مجهول = ماركة/اسم علم: يفضل كما كتبه صاحبه بحروفه الأصلية.
      if (!hit) {
        const orig = src
          .split(/\s+/)
          .find(
            (w) =>
              w.replace(/[^A-Za-z0-9]/g, '').toLowerCase() ===
              core.replace(/[^A-Za-z0-9]/g, '').toLowerCase(),
          );
        return (
          lead +
          (orig ? orig.replace(/^[("]+|[)".,:;!?\-/]+$/g, '') : core) +
          trail
        );
      }
      return lead + hit + trail;
    })
    .join(' ');
  return out
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SLOT_CD_RE, (_m, i) => arabicSlots[Number(i)] ?? '');
}

export interface TranslationQuality {
  complete: boolean;
  unknown: string[];
  total: number;
  unknownRatio: number;
  reason: string | null;
}
const SAFETY_AR = new Set(
  [
    'لا',
    'لم',
    'لن',
    'ممنوع',
    'محظور',
    'بدون',
    'خالي',
    'خال',
    'يحتوي',
    'حساسيه',
    'حمل',
    'حامل',
    'دواء',
    'ادويه',
    'مرضي',
    'تحذير',
    'جلوتين',
    'مكسرات',
    'سم',
    'تسمم',
    'جرعه',
    'منتهي',
    'كحول',
    'مضاد',
    'شراب',
  ].map(normKey),
);
function knownArWord(core: string): boolean {
  const bare = core.startsWith('ال') && core.length > 3 ? core.slice(2) : core;
  if (WORDS_NORM.has(normKey(core)) || WORDS_NORM.has(normKey(bare)))
    return true;
  const pref = core.match(/^(بال|لل|وال|فال)(.+)$/);
  if (pref) {
    const rest =
      pref[2].startsWith('ال') && pref[2].length > 3
        ? pref[2].slice(2)
        : pref[2];
    if (WORDS_NORM.has(normKey(pref[2])) || WORDS_NORM.has(normKey(rest)))
      return true;
  }
  if (core.length > 2 && 'وبل'.includes(core[0])) {
    const rest = core.slice(1);
    const restBare =
      rest.startsWith('ال') && rest.length > 3 ? rest.slice(2) : rest;
    if (WORDS_NORM.has(normKey(rest)) || WORDS_NORM.has(normKey(restBare)))
      return true;
  }
  return false;
}
/**
 * P1-1 بوابة جودة: النقل الصوتي ليس ترجمة مكتملة. كلمة مجهولة
 * واحدة قد تكون اسم علم (تُنطق)، لكن مجهولًا كثيرًا أو كلمة
 * نفي/سلامة غير معروفة = ترجمة غير مكتملة؛ العرض عندها الأصل
 * مع لافتة لغته (حقل الترجمة يفضل فاضيًا) لا نصًا لا معنى له.
 */
export function assessTranslationQuality(
  source: string | null | undefined,
  targetLang: 'ar' | 'en',
): TranslationQuality {
  const src = sanitizeContentText(source).trim();
  const done = (
    complete: boolean,
    unknown: string[],
    total: number,
    reason: string | null,
  ): TranslationQuality => ({
    complete,
    unknown,
    total,
    unknownRatio: total ? unknown.length / total : 0,
    reason,
  });
  if (!src) return done(false, [], 0, 'empty_source');
  if (targetLang === 'en') {
    if (!/[\u0600-\u06FF]/.test(src)) return done(true, [], 0, null);
    // properNameOnly follow-up: compound separators tokenise as
    // their parts here AND in the translator (splitArCompounds),
    // so a known-parts compound («كريم_مرطب», «جبنة-رومي» phrase)
    // is complete with a real translation, and an unknown part
    // still blocks exactly as the spaced form does.
    let work = ` ${normKey(
      splitArCompounds(
        src.replace(
          /https?:\/\/\S+|www\.\S+|[^\s@]+@[^\s@]+\.[^\s@]+|#[^\s#]+|@[^\s@]+/g,
          ' ',
        ),
      ),
    )} `;
    for (const [ar] of PHRASES_NORM) {
      while (work.includes(` ${ar} `)) work = work.replace(` ${ar} `, ' ');
    }
    const toks = work
      .split(/[\s/\\|،,؛;:!?؟()«»"'_-]+/)
      .map((t) => t.replace(/^[.]+|[.]+$/g, ''))
      .filter((t) => /[\u0621-\u064A\u0671-\u06D3]/.test(t));
    const unknown = toks.filter((t) => !knownArWord(t));
    const safetyUnknown = unknown.some((t) => SAFETY_AR.has(normKey(t)));
    const ratio = toks.length ? unknown.length / toks.length : 0;
    // ADV5 catalog P1-2 + Coverage TR-P1-3: safety context ANY
    // unknown word = incomplete; otherwise translation must
    // succeed unless mostly-unknown longer text.
    const safetyContext =
      /(لا|ممنوع|محظور|حساسية|حمل|حامل|حوامل|دواء|أدوية|مرضى|جرعة|جرعات|قرص|أقراص|كبسولة|ساعات|يصلح|أطفال|رضاعة|مرضعة|كلى|كبد|تحذير|تنبيه|جلوتين|مكسرات|صلاحية|انتهاء|وصفة|روشتة|طبيب|صيدلي|يوميا|يوميًا|مرتين|تناول|يؤخذ|يستخدم|يحفظ|مضاد|شراب|كحة|سعال)/.test(
        src,
      );
    // Depths P2-3: one unknown word in a SHORT text is a large
    // share of it — never pass it off as a complete translation
    // (original + language label instead).
    const incomplete =
      safetyUnknown ||
      (safetyContext && unknown.length > 0) ||
      (unknown.length >= 1 && toks.length <= 4) ||
      (unknown.length >= 2 && ratio > 0.25) ||
      (unknown.length >= 3 && ratio > 0.25);
    return done(
      !incomplete,
      unknown,
      toks.length,
      incomplete ? 'incomplete_translation_unknown_words' : null,
    );
  }
  if (!/[A-Za-z]/.test(src)) return done(true, [], 0, null);
  const toks = src
    .replace(
      /https?:\/\/\S+|www\.\S+|[^\s@]+@[^\s@]+\.[^\s@]+|#[^\s#]+|@[^\s@]+/g,
      ' ',
    )
    // i18n8 P1-2: hyphenated compounds («gluten-free») tokenise
    // as their parts, so the quality gate sees known words.
    // properNameOnly follow-up: underscore/dot compounds
    // («fresh_cream», «fresh.cream», «Coca_Cola») tokenise the
    // same way, matching the translator's part-wise handling —
    // brand exemptions below then apply per part, and an
    // unmarked lowercase unknown part still blocks.
    // properNameOnly resolve: apostrophe stays inside a token
    // (O'Brien, vendor's) and ™/®/© suffixes strip, so explicit
    // brand shapes reach the proper-name exemptions below.
    .replace(/’/g, "'")
    .replace(/([A-Za-z])\.(?=[A-Za-z])/g, '$1 ')
    .split(/[\s/\\|,;:!?()«»"_-]+/)
    .map((t) => t.replace(/^[-.'™®©]+|[-.'™®©]+$/g, ''))
    .filter((t) => /[A-Za-z]/.test(t));
  const unknown = toks.filter((t) => {
    if (/\d/.test(t)) return false; // أكواد/موديلات
    if (/^[A-Z]{2,}$/.test(t)) return false; // اختصارات
    if (/^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(t)) return false; // CamelCase ماركة
    // properNameOnly resolve: explicit brand shapes the CamelCase/
    // acronym exemptions intend to honour — lowerCamel (iPhone,
    // eBay), ampersand acronym (H&M, AT&T), apostrophe name
    // (O'Brien, D'Angelo, L'Oreal). Unmarked lowercase unknown
    // still blocks below.
    if (/^[a-z]+(?:[A-Z][a-z]*)+$/.test(t)) return false;
    if (/^[A-Z]+(?:&[A-Z]+)+$/.test(t)) return false;
    if (/^[A-Za-z]'[A-Z][a-z]+$/.test(t)) return false;
    // Possessive of a known/Titlecase word (vendor's, Ahmed's)
    // is that word, not an unknown.
    const bare = t.replace(/'s$/i, '');
    if (
      bare !== t &&
      (EN_TO_AR.has(bare.toLowerCase()) || /^[A-Z][a-z]+$/.test(bare))
    )
      return false;
    // i18n8 P2-8: a Titlecase unknown is a proper name/brand kept
    // as written («Ahmed Nagah»), not a missing translation.
    if (/^[A-Z][a-z]+$/.test(t) && !EN_TO_AR.has(t.toLowerCase())) return false;
    return !EN_TO_AR.has(t.toLowerCase());
  });
  const safetyUnknown = unknown.some((t) =>
    [
      'no',
      'not',
      'never',
      'without',
      'free',
      'allergy',
      'pregnancy',
      'pregnant',
      'children',
      'infant',
      'dose',
      'dosage',
      'warning',
      'poison',
      'expired',
      'alcohol',
      'diabetes',
      'kidney',
      'liver',
    ].includes(t.toLowerCase()),
  );
  const ratio = toks.length ? unknown.length / toks.length : 0;
  // ADV5 catalog P1-2: safety/dosage/expiry context + any unknown
  // word = incomplete (original shows with its language label).
  const safetyContext =
    /\b(no|not|never|without|free|allergy|allergic|pregnancy|pregnant|breastfeeding|dosage|dose|tablet|tablets|capsule|capsules|hours|daily|twice|children|child|kidney|liver|warning|caution|prescription|consult|expiry|expires|best before|suitable)\b/i.test(
      // Compound separators must not hide a safety word from
      // \b («do_not_take», «sugar_free»): test the spaced form.
      src.replace(/[_-]+/g, ' '),
    );
  // i18n8 P2-8: mirror the AR->EN short-text rule — one unknown
  // word in a short text is a large share of it, never stored as
  // a complete translation (original + language label instead).
  const incomplete =
    safetyUnknown ||
    (safetyContext && unknown.length > 0) ||
    (unknown.length >= 1 && toks.length <= 4) ||
    (unknown.length >= 2 && ratio > 0.3) ||
    (unknown.length >= 3 && ratio > 0.25) ||
    (unknown.length >= 4 && ratio > 0.2);
  return done(
    !incomplete,
    unknown,
    toks.length,
    incomplete ? 'incomplete_translation_unknown_words' : null,
  );
}

/**
 * سلسلة ترجمة محلية لا تفشل عمليًا (أحمد 2026-12-17 «مش عاوزين
 * فشل في الترجمة»): 1) قاموس/عبارات، 2) إعادة محاولة بنقل حرفي
 * للأسماء (عربي->إنجليزي) أو إبقاء الأصل (إنجليزي->عربي ماركات)،
 * 3) الأصل حرفيًا كشبكة أمان أخيرة (علامات/تشكيل بس). أي نص
 * غير فاضي يطلع له ناتج غير فاضي — حالة failed تفضل صدقًا
 * تقنيًا في دورة الحياة لو حصل المستحيل، بس عمليًا صفر.
 */
export function ensureLocalTranslation(
  text: string | null | undefined,
  targetLang: 'ar' | 'en',
): string {
  const src = String(text ?? '').trim();
  if (!src) return '';
  const attempts: Array<() => string> =
    targetLang === 'en'
      ? [
          () => translateArToEn(src),
          () =>
            src
              .split(/\s+/)
              .map((tok) =>
                /[\u0600-\u06FF]/.test(tok) ? transliterateArWord(tok) : tok,
              )
              .join(' '),
          () => src,
        ]
      : [() => translateEnToAr(src), () => src];
  for (const attempt of attempts) {
    try {
      const out = String(attempt() ?? '').trim();
      if (out) return out;
    } catch {
      /* إعادة المحاولة بالخطوة اللي بعدها */
    }
  }
  return src;
}

/** النسخة الإنجليزية من نص أصلي: عربي يُترجم، وإنجليزي/أرقام
 *  يفضل حرفيًا كما كتبه صاحبه (هو نفسه النسخة الإنجليزية). */
function englishVersionOf(primary: string): string {
  if (detectContentLang(primary) !== 'ar') return primary;
  // مصدر بلا حروف قابلة للترجمة (تنوين وحده): المترجم المباشر
  // يرجع فاضيًا، ونطق سلسلة الأمان له («An») ليس ترجمة تُخزن —
  // يفضل الحقل فاضيًا وتسجل دورة الحياة failed بسببها.
  // P1-1: ترجمة غير مكتملة (نقل صوتي غالب) لا تُخزن كأنها
  // ترجمة؛ الحقل يفضل فاضيًا فيعرض الأصل مع لافتة لغته.
  if (!assessTranslationQuality(primary, 'en').complete) return '';
  return translateArToEn(primary).trim()
    ? ensureLocalTranslation(primary, 'en')
    : '';
}

/** النسخة العربية من نص أصلي (فجوة EN->AR 2026-12-16): إنجليزي
 *  يُترجم عربيًا ويُخزن، وعربي/أرقام يفضل حرفيًا. قبل كده المحتوى
 *  الإنجليزي كان بيتخزن إنجليزي في الجهتين فالمشاهد العربي يشوف
 *  إنجليزي — دلوقتي الترجمة العربية مخزنة دايمًا في حقلها. */
function arabicVersionOf(primary: string): string {
  if (detectContentLang(primary) !== 'en') return primary;
  if (!assessTranslationQuality(primary, 'ar').complete) return '';
  return translateEnToAr(primary).trim()
    ? ensureLocalTranslation(primary, 'ar')
    : '';
}

export interface BilingualPair {
  ar: string;
  en: string;
}

/**
 * زوج (عربي مخزن، إنجليزي مخزن) من إدخال صاحب المحتوى أيًا كانت
 * لغته: العربي دايمًا في جهة ar والإنجليزي دايمًا في جهة en —
 * الأصل الإنجليزي حرفيًا في en وترجمته العربية في ar، والعكس.
 * لو صاحب المحتوى كتب الجهتين بنفسه يفضلوا كما هم (إلا لو الجهة
 * العربية نفسها إنجليزية والـen مختلفة: ar تتولد من الأصل).
 */
export function bilingualPair(
  primaryField?: string | null,
  enField?: string | null,
): BilingualPair {
  const primaryIn = sanitizeContentText(primaryField).trim();
  const enIn = sanitizeContentText(enField).trim();
  if (primaryIn && enIn) {
    const pLang = detectContentLang(primaryIn);
    const eLang = detectContentLang(enIn);
    // P1-3: حقلان مبدّلان (إنجليزي في العربي وعربي في الإنجليزي)
    // يُعاد كلٌّ لحقله بدل تخزينهما كما هما بلا لافتة.
    if (pLang === 'en' && eLang === 'ar') return { ar: enIn, en: primaryIn };
    // Coverage TR-P1-5: two different texts in the same language —
    // BOTH literals are preserved in their fields; the wrong-language
    // twin is shown as original + language label and recorded
    // failed/wrong-language for the owner, never silently replaced
    // by a generation from the other value.
    if (pLang === 'en' && eLang === 'en' && primaryIn !== enIn)
      return { ar: primaryIn, en: enIn };
    if (pLang === 'ar' && eLang === 'ar' && primaryIn !== enIn)
      return { ar: primaryIn, en: enIn };
    // Depths P2-4: identical twins that look like a brand/name the
    // owner deliberately set for both sides stay literal on both —
    // generating a twin would erase that intent. Sentences still
    // generate their translation.
    const brandLike =
      primaryIn === enIn &&
      (!/\s/.test(primaryIn) ||
        /^[A-Z][A-Za-z0-9+.-]*(\s+[A-Z][A-Za-z0-9+.-]*)*$/.test(primaryIn));
    // Stage5 union (depths brandLike x notify7 legacy twin): a
    // Title-Case identical twin with a REAL dictionary translation
    // ('Grilled Chicken' -> 'فراخ مشوية') is content, not a brand —
    // brand preservation only when generation yields nothing or
    // the literal itself (unknown proper name).
    if (brandLike && pLang === 'en') {
      const arGen = arabicVersionOf(primaryIn);
      if (!arGen || arGen === primaryIn) return { ar: primaryIn, en: enIn };
    } else if (brandLike) return { ar: primaryIn, en: enIn };
    if (pLang === 'en' && eLang === 'en')
      return { ar: arabicVersionOf(primaryIn), en: enIn };
    if (pLang === 'ar' && eLang === 'ar')
      return { ar: primaryIn, en: englishVersionOf(enIn) };
    return { ar: primaryIn, en: enIn };
  }
  if (enIn && !primaryIn) {
    return { ar: arabicVersionOf(enIn), en: englishVersionOf(enIn) };
  }
  if (!primaryIn) return { ar: '', en: '' };
  return { ar: arabicVersionOf(primaryIn), en: englishVersionOf(primaryIn) };
}

/**
 * تحديث زوج موجود: تعديل صاحب المحتوى اليدوي لأي جهة يفضل،
 * والجهة التانية تتجدد بس لو كانت مولدة تلقائيًا من الأصل القديم
 * (أو فاضية/إنجليزية قديمة في الجهة العربية) — تعديل يدوي سابق
 * لا يُمسح أبدًا. مسح جهة = إعادة توليد من الجهة التانية.
 */
export function resolveBilingualUpdate(
  oldAr: string | null | undefined,
  oldEn: string | null | undefined,
  newAr: string | null | undefined,
  newEn: string | null | undefined,
): BilingualPair {
  const oAr = sanitizeContentText(oldAr).trim();
  const oEn = sanitizeContentText(oldEn).trim();
  const arProvided = newAr !== undefined && newAr !== null;
  const enProvided = newEn !== undefined && newEn !== null;
  const nAr = arProvided ? sanitizeContentText(newAr).trim() : oAr;
  const nEn = enProvided ? sanitizeContentText(newEn).trim() : oEn;
  if (arProvided && enProvided && nAr !== oAr && nEn !== oEn) {
    // حفظان متزامنان من نسختين قديمتين (R2): النسخة الأخيرة تحمل
    // ترجمة مولدة من الأصل قبل التعديلين، فتختلف الجهتان عن صف
    // قاعدة البيانات الحالي دون أن يعدّل صاحب المحتوى الترجمة
    // يدويًا. علامتها: الترجمة الحالية في DB مولدة من أصلها،
    // والقادمة صيغة مولدة حرفيًا (ذهاب وعودة ثابت) لأصل آخر غير
    // الجديد — فتتجدد من الأصل الجديد بدل أن تُقرأ يدوية stale.
    // تعديل يدوي حقيقي للجهتين بصياغة غير مولدة يفضل كما هو.
    const oldEnWasAuto =
      !!oEn && (oEn === englishVersionOf(oAr) || oAr === arabicVersionOf(oEn));
    const newEnStaleAuto =
      oldEnWasAuto &&
      detectContentLang(nAr) === 'ar' &&
      nEn !== englishVersionOf(nAr) &&
      englishVersionOf(arabicVersionOf(nEn)) === nEn &&
      arabicVersionOf(nEn) !== nAr;
    if (newEnStaleAuto) {
      return { ar: arabicVersionOf(nAr), en: englishVersionOf(nAr) };
    }
    const oldArWasAuto = !!oAr && oAr === arabicVersionOf(oEn);
    const newArStaleAuto =
      oldArWasAuto &&
      detectContentLang(nEn) === 'en' &&
      nAr !== arabicVersionOf(nEn) &&
      arabicVersionOf(englishVersionOf(nAr)) === nAr &&
      englishVersionOf(nAr) !== nEn;
    if (newArStaleAuto) {
      return { ar: arabicVersionOf(nEn), en: englishVersionOf(nEn) };
    }
    return bilingualPair(nAr, nEn);
  }
  if (arProvided && nAr !== oAr) {
    if (!nAr) return { ar: nEn ? arabicVersionOf(nEn) : '', en: nEn };
    if (detectContentLang(nAr) === 'en')
      return { ar: arabicVersionOf(nAr), en: nAr };
    // Notify7 P1-2 (supersedes Coverage TR-P1-1 keep-manual): a
    // kept manual twin was shown to the public as current with no
    // stale banner — the frontend cannot know it is stale. The
    // latest edit is the source of truth; the twin regenerates
    // from it (empty when generation is incomplete, so the
    // original shows WITH its language label). Editing both
    // fields in one save still keeps both literals (above).
    return { ar: nAr, en: englishVersionOf(nAr) };
  }
  if (enProvided && nEn !== oEn) {
    if (!nEn) return { ar: nAr, en: nAr ? englishVersionOf(nAr) : '' };
    if (detectContentLang(nEn) === 'ar') return { ar: oAr || nEn, en: nEn };
    // Notify7 P1-2 mirror: «arWasGenerated» never detected a
    // generated Arabic twin because it IS Arabic, so editing the
    // English original kept the old generated Arabic displayed
    // as current. Detect generation by round-trip: if the Arabic
    // twin was generated from the OLD English, regenerate it
    // from the new English (empty if incomplete -> original +
    // label). If Arabic is the manual original, an English-only
    // edit is a manual translation edit — the original stays.
    // Declared tradeoff: a manual original byte-identical to the
    // generated form is indistinguishable from a generated twin
    // and regenerates; provenance is not stored on the pair.
    const arWasGenerated =
      !oAr || detectContentLang(oAr) === 'en' || oAr === arabicVersionOf(oEn);
    return { ar: arWasGenerated ? arabicVersionOf(nEn) : oAr, en: nEn };
  }
  return bilingualPair(nAr, nEn);
}

/** أزواج حقول المحتوى على أي كيان: [حقل أصلي, حقل إنجليزي].
 *  الحقل العربي المخزن مشتق: الأصلي لو اسمه *Ar، وإلا *Ar توأم
 *  (title->titleAr) — الأصل غير العربي الاسم يفضل حرفيًا في حقله
 *  (عنوان وظيفة إنجليزي يرجع كما هو) وترجمته العربية تسكن التوأم. */
export const CONTENT_I18N_PAIRS: Array<[string, string]> = [
  ['nameAr', 'nameEn'],
  ['titleAr', 'titleEn'],
  ['title', 'titleEn'],
  ['description', 'descriptionEn'],
  ['body', 'bodyEn'],
  ['bodyAr', 'bodyEn'],
  ['text', 'textEn'],
  ['features', 'featuresEn'],
  ['specialization', 'specializationEn'],
  ['companyName', 'companyNameEn'],
  ['location', 'locationEn'],
  ['salaryText', 'salaryTextEn'],
  ['type', 'typeEn'],
  ['area', 'areaEn'],
  ['hours', 'hoursEn'],
  ['closedReason', 'closedReasonEn'],
  ['subtype', 'subtypeEn'],
  ['name', 'nameEn'],
  ['experience', 'experienceEn'],
  // P2-6: محتوى كان بلا توائم (تقييم/دعم/رسائل طلب/دور/عنوان/منطقة)
  ['comment', 'commentEn'],
  ['subject', 'subjectEn'],
  ['label', 'labelEn'],
  ['placeName', 'placeNameEn'],
  ['source', 'sourceEn'],
  ['cat', 'catEn'],
  // ADV6 P2-26: menu section twin.
  ['menuSection', 'menuSectionEn'],
];

function arabicTwinKey(primaryKey: string): string {
  return primaryKey.endsWith('Ar') ? primaryKey : `${primaryKey}Ar`;
}

/**
 * يطبق الترجمة على كيان قبل الحفظ: كل زوج موجود فعليًا على الكيان
 * (الحقل الإنجليزي معرف) يُحسم ثلاثيًا — أصل + عربي مخزن +
 * إنجليزي مخزن. أسماء الأشخاص لا تمر هنا (بلا حقل إنجليزي).
 * الأصل غير *Ar لا يُكتب فوقه أبدًا؛ الأصل *Ar الإنجليزي يتنقل
 * حرفيًا لحقل الإنجليزي وترجمته العربية تحل في *Ar.
 */
/** ADV5 catalog P2-11: word-boundary cap for GENERATED twins. */
export function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return (at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd();
}
const GENERATED_TWIN_CAPS: Array<[RegExp, number]> = [
  [/(description|body|text|features|comment|experience|notes|details)/i, 2000],
  [
    /(name|title|specialization|companyName|location|type|area|subtype|label|placeName|subject|source|unit|category)/i,
    255,
  ],
];
function capGeneratedTwin(key: string, value: string, manual: string): string {
  if (value === manual) return value;
  for (const [re, max] of GENERATED_TWIN_CAPS) {
    if (re.test(key)) return truncateAtWord(value, max);
  }
  return value;
}

export function applyContentI18n(
  entity: Record<string, unknown>,
  old?: Record<string, unknown> | null,
): void {
  if (translationFrozenCache) {
    // Frozen: sanitise control chars only; never generate, never
    // overwrite the owner's original or manual translation.
    for (const [primaryKey, enKey] of CONTENT_I18N_PAIRS) {
      for (const k of [primaryKey, arabicTwinKey(primaryKey), enKey]) {
        if (typeof entity[k] === 'string')
          entity[k] = sanitizeContentText(scalarText(entity[k]));
      }
    }
    return;
  }
  for (const [primaryKey, enKey] of CONTENT_I18N_PAIRS) {
    const arKey = arabicTwinKey(primaryKey);
    if (!(enKey in entity) && !(old && enKey in old)) continue;
    if (
      !(primaryKey in entity) &&
      !(arKey in entity) &&
      !(old && (primaryKey in old || arKey in old))
    )
      continue;
    const curPrimary = entity[primaryKey] as string | null | undefined;
    const curAr = entity[arKey] as string | null | undefined;
    const curEn = entity[enKey] as string | null | undefined;
    if (
      [curPrimary, curAr, curEn].some((v) => typeof v !== 'string' && v != null)
    )
      continue;
    // P2-2: تعقيم حروف التحكم من الحقول نفسها قبل الحفظ.
    for (const k of [primaryKey, arKey, enKey]) {
      if (typeof entity[k] === 'string')
        entity[k] = sanitizeContentText(scalarText(entity[k]));
    }
    const primary = scalarText(entity[primaryKey]).trim();
    const arIn = scalarText(entity[arKey]).trim();
    const enIn = scalarText(entity[enKey]).trim();
    if (!primary && !arIn && !enIn) continue;
    // P2-4: زوج *Ar وزوج عام على نفس *En (nameAr/name) لا
    // يتصارعان: لو الأصل العام موجود ومختلف عن التوأم فهو مصدر
    // الحسم في زوجه، وزوج *Ar يُتخطى.
    if (primaryKey.endsWith('Ar')) {
      const generic = primaryKey.slice(0, -2);
      const genericVal = scalarText(entity[generic]).trim();
      if (
        genericVal &&
        genericVal !== arIn &&
        CONTENT_I18N_PAIRS.some(([pk, ek]) => pk === generic && ek === enKey)
      )
        continue;
    }
    // مصدر الحسم: الأصل المكتوب، وإلا العربي/الإنجليزي الموجود.
    // صف قديم أصلُه إنجليزي وتوأمه العربي فاضي/إنجليزي: يتولد دلوقتي.
    const pair =
      !old && arKey !== primaryKey && primary && arIn && primary !== arIn
        ? {
            // P2-4: الأصل العام مصدر الإنجليزي، والتوأم العربي
            // اليدوي يفضل عربيًا (لا ترجمة من التوأم بدل الأصل).
            ar:
              detectContentLang(arIn) === 'ar'
                ? arIn
                : arabicVersionOf(primary),
            en:
              enIn &&
              detectContentLang(enIn) === 'en' &&
              enIn !== englishVersionOf(arIn)
                ? enIn
                : englishVersionOf(primary),
          }
        : old
          ? resolveBilingualUpdate(
              (old[arKey] as string | null) ??
                (old[primaryKey] as string | null),
              old[enKey] as string | null,
              arKey === primaryKey ? curPrimary : arIn || primary,
              curEn,
            )
          : bilingualPair(
              arKey === primaryKey ? primary : arIn || primary,
              enIn,
            );
    // لما الأصل غير *Ar ومكتوب إنجليزي والتوأم العربي جاي من
    // النموذج فاضي: pair.ar مولدة من الأصل (arIn||primary) صح.
    // ولما التوأم عربي يدوي والأصل إنجليزي: يفضل اليدوي.
    let arOut = pair.ar;
    // الأصل نفسه اتغير والتوأم العربي ثابت من الصف القديم وكان
    // مولدًا منه: يتجدد من الأصل الجديد (اليدوي المختلف يفضل).
    if (
      old &&
      arKey !== primaryKey &&
      primary &&
      primary !== scalarText(old[primaryKey]).trim() &&
      arIn === scalarText(old[arKey]).trim()
    ) {
      arOut = arabicVersionOf(primary);
    }
    if (
      arKey !== primaryKey &&
      arIn &&
      detectContentLang(arIn) === 'ar' &&
      primary &&
      detectContentLang(primary) === 'en' &&
      !old
    ) {
      arOut = arIn;
    }
    if (
      !arOut &&
      old &&
      arKey !== primaryKey &&
      arIn &&
      enIn &&
      detectContentLang(enIn) === 'en' &&
      scalarText(old[arKey]).trim() === arIn &&
      arIn === arabicVersionOf(scalarText(old[enKey]).trim()) &&
      enIn !== scalarText(old[enKey]).trim()
    ) {
      // Coverage TR-P1-1: regeneration came back empty — clear the
      // stale generated twin (original + label) instead of leaving
      // the old Arabic displayed as current.
      entity[arKey] = null;
    }
    if (
      arOut &&
      (arKey in entity || (old && arKey in old)) &&
      arOut !== arIn &&
      !(
        curAr == null &&
        !(arKey in entity) &&
        old &&
        arOut === scalarText(old[arKey]).trim()
      )
    ) {
      entity[arKey] = capGeneratedTwin(arKey, arOut, arIn);
    }
    let enOut = pair.en || (primary ? englishVersionOf(primary) : '');
    if (
      old &&
      primary &&
      primary !== scalarText(old[primaryKey]).trim() &&
      enIn === scalarText(old[enKey]).trim()
    ) {
      enOut = englishVersionOf(primary);
    }
    if (
      enOut &&
      enOut !== enIn &&
      !(
        curEn == null &&
        !(enKey in entity) &&
        old &&
        enOut === scalarText(old[enKey]).trim()
      )
    ) {
      entity[enKey] = capGeneratedTwin(enKey, enOut, enIn);
    } else if (
      !enOut &&
      enIn &&
      enKey in entity &&
      (detectContentLang(enIn) === 'ar' ||
        (old &&
          (primary !== scalarText(old[primaryKey]).trim() ||
            arIn !== scalarText(old[arKey]).trim())))
    ) {
      // ترجمة قديمة/بلغة خاطئة والأصل اتغير أو التجديد ناقص:
      // تُمسح فيظهر الأصل مع لافتته بدل القديمة كأنها حالية.
      entity[enKey] = null;
    }
  }
  // P2-6: توائم مصفوفات/JSON (مناطق تغطية/مقاسات/مزايا خطط).
  const arrayTwins: Array<[string, string, boolean]> = [
    ['coverageAreas', 'coverageAreasEn', true],
    ['sizes', 'sizesEn', true],
  ];
  for (const [srcKey, enKey, properNames] of arrayTwins) {
    if (!(enKey in entity) || !Array.isArray(entity[srcKey])) continue;
    entity[enKey] = (entity[srcKey] as unknown[]).map((v) =>
      typeof v === 'string'
        ? properNames
          ? translateArToEn(sanitizeContentText(v)) || v
          : englishVersionOf(v) || v
        : v,
    );
  }
  if (
    'featuresEn' in entity &&
    entity.features &&
    typeof entity.features === 'object' &&
    !Array.isArray(entity.features)
  ) {
    const translateValue = (v: unknown): unknown =>
      typeof v === 'string'
        ? englishVersionOf(v) || v
        : Array.isArray(v)
          ? v.map(translateValue)
          : v && typeof v === 'object'
            ? Object.fromEntries(
                Object.entries(v as Record<string, unknown>).map(([k, x]) => [
                  k,
                  translateValue(x),
                ]),
              )
            : v;
    entity.featuresEn = translateValue(entity.features);
  }
}

/**
 * R3 EN residue (2026-12-17): fill missing translations ON READ for
 * rows written before the subscriber existed (legacy/demo seed rows
 * with nameEn/descriptionEn/titleEn = null reached the EN screen as
 * raw Arabic). Returns a shallow copy; the stored row and the
 * owner's original text are never modified, and a manually written
 * translation is never overwritten — only empty sides are filled.
 */
/**
 * i18n8 P1-1: a stale/failed/pending twin must never reach the
 * customer as current. Masking follows the display policy
 * (default 'original': twin -> null, so the frontend shows the
 * original + its language label; 'hide': '' + hidden marker;
 * 'current': explicit owner choice keeps the text). The stale
 * marker travels with the row either way; the stored manual
 * text itself is untouched (owner review/retry still sees it
 * through the translation-status surface).
 */
export function maskStaleTranslationFields<T extends Record<string, unknown>>(
  row: T,
  staleFields: Iterable<string>,
): T {
  const fields = [...new Set(staleFields)].filter(Boolean);
  if (!fields.length) return row;
  const policy = String(process.env.TRANSLATION_DISPLAY_POLICY ?? '')
    .trim()
    .toLowerCase();
  const out: Record<string, unknown> = { ...row };
  for (const f of fields) {
    out[`${f}TranslationStale`] = true;
    if (policy === 'current') continue;
    if (policy === 'hide') {
      out[f] = '';
      out[`${f}TranslationHidden`] = true;
    } else {
      out[f] = null;
    }
  }
  out.translationStaleFields = fields;
  return out as T;
}

/**
 * i18n8 P1-1: stale/failed/pending fields per entity id from the
 * lifecycle table, verified against the row's current twin text
 * by the caller (a record whose translatedText no longer matches
 * the row is not masking a newer manual edit). Best-effort: a
 * legacy DB without the table returns an empty map.
 */
export async function fetchStaleTranslationFields(
  ds: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  entityTable: string,
  ids: string[],
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  const uniq = [...new Set(ids)].filter(
    (id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id),
  );
  if (!uniq.length || typeof ds?.query !== 'function') return out;
  try {
    const rows = (await ds.query(
      `SELECT "entityId"::text AS "entityId", field,
              "translatedText" AS "translatedText"
         FROM public.content_translations
        WHERE "entityTable" = $1
          AND "entityId" = ANY($2::uuid[])
          AND status IN ('stale', 'failed', 'pending')
          AND "translatedText" IS NOT NULL
          AND trim("translatedText") <> ''`,
      [entityTable, uniq],
    )) as Array<{
      entityId: string;
      field: string;
      translatedText: string;
    }>;
    for (const r of rows ?? []) {
      if (!r?.entityId || !r?.field) continue;
      const byField = out.get(r.entityId) ?? new Map<string, string>();
      byField.set(r.field, String(r.translatedText ?? ''));
      out.set(r.entityId, byField);
    }
  } catch {
    /* legacy DB without lifecycle table: no masking data */
  }
  return out;
}

/** Fields from a stale map whose recorded twin still matches the
 *  row's current value (trimmed) — those are the ones to mask. */
export function staleFieldsMatchingRow(
  row: Record<string, unknown>,
  byField: Map<string, string> | undefined,
): string[] {
  if (!byField) return [];
  const fields: string[] = [];
  for (const [field, recorded] of byField) {
    const current = row[field];
    if (
      typeof current === 'string' &&
      current.trim() &&
      current.trim() === recorded.trim()
    )
      fields.push(field);
  }
  return fields;
}

/**
 * i18n8 stale-rest: one wiring helper for every remaining entity
 * read path. Fetches stale/failed/pending fields for the page,
 * masks twins that still match the row for ordinary readers
 * (original + language label, stored manual text untouched), and
 * keeps text + stale marker for a privileged reader (the author /
 * owner / full manager reviewing his own content). Returns filled
 * shallow copies; stored rows are never modified.
 */
export async function fillRowsWithStaleMask<T extends { id?: unknown }>(
  ds:
    | { query: (sql: string, params?: unknown[]) => Promise<unknown> }
    | null
    | undefined,
  entityTable: string,
  rows: T[],
  privileged?: boolean | ((row: T) => boolean),
): Promise<Array<T & Record<string, unknown>>> {
  if (!rows.length) return [];
  const staleById = ds
    ? await fetchStaleTranslationFields(
        ds,
        entityTable,
        rows.map((r) => String(r.id ?? '')),
      )
    : new Map<string, Map<string, string>>();
  return rows.map((r) => {
    const row = r as unknown as Record<string, unknown>;
    const stale = staleFieldsMatchingRow(row, staleById.get(String(r.id)));
    const own =
      typeof privileged === 'function' ? privileged(r) : !!privileged;
    const filled = (
      own
        ? fillContentI18nOnRead(row)
        : fillContentI18nOnRead(row, stale)
    ) as Record<string, unknown>;
    if (own && stale.length) {
      for (const f of stale) filled[`${f}TranslationStale`] = true;
      filled.translationStaleFields = stale;
    }
    return filled as T & Record<string, unknown>;
  });
}

export function fillContentI18nOnRead<T extends Record<string, unknown>>(
  row: T,
  staleFields?: Iterable<string>,
): T {
  if (!row || typeof row !== 'object') return row;
  const out: Record<string, unknown> = { ...row };
  // P1-2: سياسة العرض لها مستهلك فعلي في مسار القراءة.
  // الافتراضي original (قرار أحمد): ناقص/قديم => null فيظهر
  // الأصل+لافتة. current يبقي الناتج الحالي، hide يخفي جهة
  // الترجمة ويعلّمها صراحة للمستهلك.
  const policy = String(process.env.TRANSLATION_DISPLAY_POLICY ?? '')
    .trim()
    .toLowerCase();
  for (const [primaryKey, enKey] of CONTENT_I18N_PAIRS) {
    const arKey = arabicTwinKey(primaryKey);
    const primary =
      typeof out[primaryKey] === 'string'
        ? sanitizeContentText(scalarText(out[primaryKey])).trim()
        : '';
    const arIn =
      typeof out[arKey] === 'string'
        ? sanitizeContentText(scalarText(out[arKey])).trim()
        : '';
    const enIn =
      typeof out[enKey] === 'string'
        ? sanitizeContentText(scalarText(out[enKey])).trim()
        : '';
    const source = primary || arIn;
    if (!source && !enIn) continue;
    // P2-4: الأصل العام المختلف عن التوأم هو مصدر الإنجليزي.
    const enSource =
      primary && arIn && primary !== arIn && arKey !== primaryKey
        ? primary
        : source;
    if (!enIn && enSource) {
      out[enKey] = englishVersionOf(enSource) || null;
    } else if (
      enIn &&
      enSource &&
      detectContentLang(enSource) === 'ar' &&
      (detectContentLang(enIn) === 'ar' ||
        (enIn === translateArToEn(enSource) &&
          !assessTranslationQuality(enSource, 'en').complete))
    ) {
      // P1-1/P1-3 عند القراءة: نقل صوتي قديم أو عربي في حقل
      // الإنجليزي لا يُعرض كترجمة؛ null => أصل + لافتة.
      if (policy === 'current') {
        // يبقى الناتج الحالي كما هو باختيار المالك الصريح.
      } else if (policy === 'hide') {
        out[enKey] = '';
        out[`${enKey}TranslationHidden`] = true;
      } else {
        out[enKey] = englishVersionOf(enSource) || null;
      }
    }
    if (
      !arIn &&
      arKey !== primaryKey &&
      (primary || enIn) &&
      detectContentLang(primary || enIn) === 'en'
    ) {
      out[arKey] = arabicVersionOf(primary || enIn) || null;
    } else if (
      arIn &&
      arKey !== primaryKey &&
      enIn &&
      detectContentLang(enIn) === 'en' &&
      detectContentLang(arIn) === 'en' &&
      arIn !== enIn
    ) {
      // Coverage TR-P1-4: display policy applies to BOTH directions.
      if (policy === 'current') {
        // keep as-is by explicit owner policy
      } else if (policy === 'hide') {
        out[arKey] = '';
        out[`${arKey}TranslationHidden`] = true;
      } else {
        out[arKey] = arabicVersionOf(enIn) || null;
      }
    }
  }
  // i18n8 P1-1: mask stale twins AFTER filling, so a stale manual
  // twin is never refilled/regenerated into a "current" display
  // and never shown as-is to the customer (original + label).
  const stale = new Set<string>(staleFields ?? []);
  const carried = (row as Record<string, unknown>).translationStaleFields;
  if (Array.isArray(carried))
    for (const f of carried) if (typeof f === 'string') stale.add(f);
  if (stale.size) return maskStaleTranslationFields(out as T, stale);
  return out as T;
}
