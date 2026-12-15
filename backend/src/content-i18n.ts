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

/** عبارات متعددة الكلمات أولًا (قبل كلمة-كلمة). */
const PHRASES: Array<[string, string]> = [
  ['زيت زيتون', 'Olive Oil'], ['زيت عباد الشمس', 'Sunflower Oil'],
  ['صدور فراخ', 'Chicken Breast'], ['صدور دجاج', 'Chicken Breast'],
  ['لحم بقري', 'Beef'], ['لحم ضأن', 'Lamb'], ['كبدة بلدي', 'Local Liver'],
  ['جبنة قريش', 'Cottage Cheese'], ['جبنة رومي', 'Rumi Cheese'],
  ['جبنة بيضاء', 'White Cheese'], ['لبن رايب', 'Rayeb Milk'],
  ['عصير برتقال', 'Orange Juice'], ['عصير مانجو', 'Mango Juice'],
  ['مياه معدنية', 'Mineral Water'], ['سكر أبيض', 'White Sugar'],
  ['دقيق فاخر', 'Premium Flour'], ['أرز بسمتي', 'Basmati Rice'],
  ['أرز مصري', 'Egyptian Rice'], ['مكرونة اسباجتي', 'Spaghetti Pasta'],
  ['صلصة طماطم', 'Tomato Sauce'], ['فول مدمس', 'Fava Beans'],
  ['طعمية سخنة', 'Hot Falafel'], ['عيش بلدي', 'Baladi Bread'],
  ['عيش فينو', 'Fino Bread'], ['حلاوة طحينية', 'Halawa Tahini'],
  ['عسل نحل', 'Honey'], ['عسل أسود', 'Black Honey'],
  ['شاي أحمر', 'Black Tea'], ['قهوة تركي', 'Turkish Coffee'],
  ['قهوة عربي', 'Arabic Coffee'], ['نسكافيه جولد', 'Nescafe Gold'],
  ['فراخ مشوية', 'Grilled Chicken'], ['فراخ محمرة', 'Fried Chicken'],
  ['كفتة مشوية', 'Grilled Kofta'], ['مشويات مشكلة', 'Mixed Grill'],
  ['بيتزا مارجريتا', 'Margherita Pizza'], ['بيتزا خضار', 'Vegetable Pizza'],
  ['ساندويتش فراخ', 'Chicken Sandwich'], ['برجر لحم', 'Beef Burger'],
  ['برجر فراخ', 'Chicken Burger'], ['بطاطس محمرة', 'French Fries'],
  ['سلطة خضراء', 'Green Salad'], ['سلطة طحينة', 'Tahini Salad'],
  ['شوربة عدس', 'Lentil Soup'], ['محشي ورق عنب', 'Stuffed Vine Leaves'],
  ['أم علي', 'Om Ali'], ['رز بلبن', 'Rice Pudding'],
  ['كنافة نابلسية', 'Nabulsi Kunafa'], ['بسبوسة سادة', 'Plain Basbousa'],
  ['تيشيرت قطن', 'Cotton T-Shirt'], ['قميص رجالي', 'Men Shirt'],
  ['بنطلون جينز', 'Jeans Pants'], ['فستان سهرة', 'Evening Dress'],
  ['عباية سوداء', 'Black Abaya'], ['حذاء رياضي', 'Sports Shoes'],
  ['شنطة يد', 'Handbag'], ['ساعة يد', 'Wrist Watch'],
  ['نظارة شمس', 'Sunglasses'], ['عطر رجالي', 'Men Perfume'],
  ['عطر حريمي', 'Women Perfume'], ['كريم مرطب', 'Moisturizing Cream'],
  ['شامبو شعر', 'Hair Shampoo'], ['صابون طبيعي', 'Natural Soap'],
  ['معجون أسنان', 'Toothpaste'], ['فرشاة أسنان', 'Toothbrush'],
  ['حفاضات أطفال', 'Baby Diapers'], ['لبن أطفال', 'Baby Milk'],
  ['موبايل سامسونج', 'Samsung Mobile'], ['سماعات بلوتوث', 'Bluetooth Headphones'],
  ['شاحن سريع', 'Fast Charger'], ['كابل شحن', 'Charging Cable'],
  ['جراب موبايل', 'Mobile Case'], ['شاشة حماية', 'Screen Protector'],
  ['لابتوب مستعمل', 'Used Laptop'], ['ثلاجة بابين', 'Two-Door Refrigerator'],
  ['غسالة أوتوماتيك', 'Automatic Washing Machine'], ['تكييف سبليت', 'Split Air Conditioner'],
  ['مروحة سقف', 'Ceiling Fan'], ['سخان مياه', 'Water Heater'],
  ['شقة للبيع', 'Apartment for Sale'], ['شقة للإيجار', 'Apartment for Rent'],
  ['أرض للبيع', 'Land for Sale'], ['محل تجاري', 'Commercial Shop'],
  ['سيارة مستعملة', 'Used Car'], ['سيارة جديدة', 'New Car'],
  ['تأجير سيارات', 'Car Rental'], ['صيانة سيارات', 'Car Maintenance'],
  ['غسيل سيارات', 'Car Wash'], ['قطع غيار', 'Spare Parts'],
  ['كشف طبي', 'Medical Checkup'], ['تحاليل طبية', 'Medical Tests'],
  ['أشعة سينية', 'X-Ray'], ['دواء ضغط', 'Blood Pressure Medicine'],
  ['فيتامين سي', 'Vitamin C'], ['مسكن ألم', 'Painkiller'],
  ['خدمة تنظيف', 'Cleaning Service'], ['خدمة صيانة', 'Maintenance Service'],
  ['سباكة وصيانة', 'Plumbing and Maintenance'], ['نقل عفش', 'Furniture Moving'],
  ['توصيل طلبات', 'Order Delivery'], ['حجز ملعب', 'Field Booking'],
  ['ملعب كرة قدم', 'Football Field'], ['قاعة أفراح', 'Wedding Hall'],
  ['تصوير أفراح', 'Wedding Photography'], ['دروس خصوصية', 'Private Lessons'],
  ['كورس إنجليزي', 'English Course'], ['تعليم قيادة', 'Driving Lessons'],
  ['وظيفة شاغرة', 'Job Vacancy'], ['مطلوب موظف', 'Employee Wanted'],
  ['مطلوب مندوب', 'Courier Wanted'], ['دوام كامل', 'Full Time'],
  ['دوام جزئي', 'Part Time'], ['خبرة سابقة', 'Previous Experience'],
  ['إيصال مكرر', 'Duplicate receipt'], ['الطلب غير صحيح', 'Invalid request'],
];

/** قاموس كلمات مفردة عربي -> إنجليزي (منتجات/خدمات/محتوى عام). */
const WORDS: Record<string, string> = {
  // أكل وشرب
  فراخ: 'Chicken', دجاج: 'Chicken', لحم: 'Meat', لحمة: 'Meat', كفتة: 'Kofta',
  كباب: 'Kebab', سمك: 'Fish', جمبري: 'Shrimp', كبدة: 'Liver', سجق: 'Sausage',
  بسطرمة: 'Pastrami', لانشون: 'Luncheon', جبنة: 'Cheese', لبن: 'Milk', حليب: 'Milk',
  زبادي: 'Yogurt', قشطة: 'Cream', زبدة: 'Butter', سمن: 'Ghee', بيض: 'Eggs',
  خبز: 'Bread', عيش: 'Bread', أرز: 'Rice', رز: 'Rice', مكرونة: 'Pasta',
  دقيق: 'Flour', سكر: 'Sugar', ملح: 'Salt', زيت: 'Oil', خل: 'Vinegar',
  صلصة: 'Sauce', طماطم: 'Tomato', بطاطس: 'Potato', بصل: 'Onion', ثوم: 'Garlic',
  خيار: 'Cucumber', جزر: 'Carrot', فلفل: 'Pepper', باذنجان: 'Eggplant',
  كوسة: 'Zucchini', ملوخية: 'Molokhia', بامية: 'Okra', سبانخ: 'Spinach',
  خس: 'Lettuce', جرجير: 'Arugula', بقدونس: 'Parsley', ليمون: 'Lemon',
  برتقال: 'Orange', تفاح: 'Apple', موز: 'Banana', مانجو: 'Mango', عنب: 'Grapes',
  بطيخ: 'Watermelon', فراولة: 'Strawberry', خوخ: 'Peach', كمثرى: 'Pear',
  تمر: 'Dates', بلح: 'Dates', عسل: 'Honey', شاي: 'Tea', قهوة: 'Coffee',
  عصير: 'Juice', مياه: 'Water', ماء: 'Water', كولا: 'Cola', مشروب: 'Drink',
  بيتزا: 'Pizza', برجر: 'Burger', ساندويتش: 'Sandwich', شاورما: 'Shawarma',
  طعمية: 'Falafel', فول: 'Fava Beans', عدس: 'Lentils', حمص: 'Chickpeas',
  محشي: 'Stuffed', مشويات: 'Grill', مشوي: 'Grilled', مشوية: 'Grilled',
  مقلي: 'Fried', مقلية: 'Fried', محمر: 'Fried', محمرة: 'Fried',
  مسلوق: 'Boiled', مطبوخ: 'Cooked', طازج: 'Fresh', طازجة: 'Fresh',
  بلدي: 'Local', فاخر: 'Premium', فاخرة: 'Premium', طبيعي: 'Natural',
  طبيعية: 'Natural', عضوي: 'Organic', مجمد: 'Frozen', مجمدة: 'Frozen',
  معلب: 'Canned', معلبة: 'Canned', حار: 'Spicy', حارة: 'Spicy',
  حلو: 'Sweet', حلوة: 'Sweet', سادة: 'Plain', بالشوكولاتة: 'Chocolate',
  شوكولاتة: 'Chocolate', فانيليا: 'Vanilla', كراميل: 'Caramel',
  كنافة: 'Kunafa', بسبوسة: 'Basbousa', بقلاوة: 'Baklava', جلاش: 'Goulash',
  كيك: 'Cake', تورتة: 'Cake', بسكويت: 'Biscuit', كوكيز: 'Cookies',
  آيس: 'Ice', كريم: 'Cream', سلطة: 'Salad', شوربة: 'Soup', طحينة: 'Tahini',
  مخلل: 'Pickles', زيتون: 'Olives', مكسرات: 'Nuts', لوز: 'Almonds',
  كاجو: 'Cashew', فستق: 'Pistachio', سوداني: 'Peanuts', سمسم: 'Sesame',
  // ملابس وعناية
  تيشيرت: 'T-Shirt', قميص: 'Shirt', بنطلون: 'Pants', فستان: 'Dress',
  عباية: 'Abaya', حجاب: 'Hijab', طرحة: 'Scarf', جاكيت: 'Jacket',
  معطف: 'Coat', بلوفر: 'Sweater', شورت: 'Shorts', جيبة: 'Skirt',
  حذاء: 'Shoes', كوتشي: 'Sneakers', صندل: 'Sandals', شبشب: 'Slippers',
  شراب: 'Socks', شنطة: 'Bag', محفظة: 'Wallet', حزام: 'Belt',
  ساعة: 'Watch', نظارة: 'Glasses', خاتم: 'Ring', سلسلة: 'Necklace',
  عطر: 'Perfume', برفان: 'Perfume', شامبو: 'Shampoo', صابون: 'Soap',
  مرطب: 'Moisturizer', واقي: 'Protector', مكياج: 'Makeup', أحمر: 'Red',
  أسود: 'Black', أبيض: 'White', أزرق: 'Blue', أخضر: 'Green',
  أصفر: 'Yellow', وردي: 'Pink', بني: 'Brown', رمادي: 'Gray',
  قطن: 'Cotton', جلد: 'Leather', صوف: 'Wool', حرير: 'Silk',
  رجالي: 'Men', حريمي: 'Women', نسائي: 'Women', أطفال: 'Kids',
  بناتي: 'Girls', ولادي: 'Boys', كبير: 'Large', صغير: 'Small',
  متوسط: 'Medium', طويل: 'Long', قصير: 'Short', جديد: 'New',
  جديدة: 'New', مستعمل: 'Used', مستعملة: 'Used',
  // إلكترونيات وأجهزة
  موبايل: 'Mobile', هاتف: 'Phone', تليفون: 'Phone', لابتوب: 'Laptop',
  كمبيوتر: 'Computer', شاشة: 'Screen', تلفزيون: 'TV', سماعات: 'Headphones',
  سماعة: 'Headphone', شاحن: 'Charger', كابل: 'Cable', بطارية: 'Battery',
  ثلاجة: 'Refrigerator', غسالة: 'Washing Machine', تكييف: 'Air Conditioner',
  مروحة: 'Fan', سخان: 'Heater', بوتاجاز: 'Stove', فرن: 'Oven',
  ميكروويف: 'Microwave', خلاط: 'Blender', مكواة: 'Iron', مكنسة: 'Vacuum',
  لمبة: 'Lamp', كشاف: 'Flashlight', راوتر: 'Router', طابعة: 'Printer',
  كاميرا: 'Camera', ذاكرة: 'Memory', قرص: 'Disk', لوحة: 'Board',
  // صحة
  دواء: 'Medicine', فيتامين: 'Vitamin', مسكن: 'Painkiller', مضاد: 'Antibiotic',
  كشف: 'Checkup', تحليل: 'Test', تحاليل: 'Tests', أشعة: 'X-Ray',
  دكتور: 'Doctor', طبيب: 'Doctor', عيادة: 'Clinic', صيدلية: 'Pharmacy',
  مستشفى: 'Hospital', أسنان: 'Dental', عيون: 'Eye', جلدية: 'Dermatology',
  أطفال_تخصص: 'Pediatrics', باطنة: 'Internal Medicine', عظام: 'Orthopedics',
  // عقارات وسيارات ووظائف وخدمات
  شقة: 'Apartment', فيلا: 'Villa', أرض: 'Land', محل: 'Shop',
  مكتب: 'Office', مخزن: 'Warehouse', غرفة: 'Room', غرف: 'Rooms',
  حمام: 'Bathroom', مطبخ: 'Kitchen', بلكونة: 'Balcony', دور: 'Floor',
  للبيع: 'for Sale', للإيجار: 'for Rent', إيجار: 'Rent', بيع: 'Sale',
  سيارة: 'Car', عربية: 'Car', موتوسيكل: 'Motorcycle', دراجة: 'Bicycle',
  تأجير: 'Rental', صيانة: 'Maintenance', غسيل: 'Wash', إصلاح: 'Repair',
  وظيفة: 'Job', وظائف: 'Jobs', مطلوب: 'Wanted', موظف: 'Employee',
  موظفة: 'Employee', عامل: 'Worker', سائق: 'Driver', مندوب: 'Courier',
  محاسب: 'Accountant', مهندس: 'Engineer', مدرس: 'Teacher', ممرض: 'Nurse',
  راتب: 'Salary', خبرة: 'Experience', دوام: 'Shift', عمل: 'Work',
  خدمة: 'Service', خدمات: 'Services', تنظيف: 'Cleaning', نقل: 'Moving',
  توصيل: 'Delivery', شحن: 'Shipping', حجز: 'Booking', ملعب: 'Field',
  قاعة: 'Hall', فرح: 'Wedding', أفراح: 'Weddings', تصوير: 'Photography',
  دروس: 'Lessons', كورس: 'Course', تعليم: 'Education', تدريب: 'Training',
  // عام
  عرض: 'Offer', عروض: 'Offers', خصم: 'Discount', تخفيض: 'Discount',
  سعر: 'Price', مجاني: 'Free', مجانا: 'Free', توصيل_سريع: 'Fast Delivery',
  سريع: 'Fast', سريعة: 'Fast', جودة: 'Quality', عالية: 'High',
  أفضل: 'Best', أحسن: 'Best', ممتاز: 'Excellent', رائع: 'Great',
  كيلو: 'Kilo', جرام: 'Gram', لتر: 'Liter', متر: 'Meter',
  قطعة: 'Piece', عبوة: 'Pack', علبة: 'Box', كرتونة: 'Carton',
  يوم: 'Day', شهر: 'Month', سنة: 'Year', ساعة_وقت: 'Hour',
  من: 'from', إلى: 'to', في: 'in', على: 'on', مع: 'with',
  و: 'and', أو: 'or', بدون: 'without', عند: 'at', قبل: 'before',
  بعد: 'after', كل: 'every', جميع: 'all', هذا: 'this', هذه: 'this',
  منتج: 'Product', منتجات: 'Products', قسم: 'Section', نشاط: 'Activity',
  شركة: 'Company', مطعم: 'Restaurant', كافيه: 'Cafe', سوبر: 'Super',
  ماركت: 'Market', مول: 'Mall', سوق: 'Market', مركز: 'Center',
  مدينة: 'City', قرية: 'Village', منطقة: 'Area', شارع: 'Street',
  طريق: 'Road', حي: 'District', منزل: 'Home', بيت: 'House',
  حديقة: 'Garden', مدرسة: 'School', جامعة: 'University', مسجد: 'Mosque',
  كنيسة: 'Church', بنك: 'Bank', مكتبة: 'Library', صالون: 'Salon',
  حلاق: 'Barber', كوافير: 'Hairdresser', خياط: 'Tailor', نجار: 'Carpenter',
  سباك: 'Plumber', كهربائي: 'Electrician', دهان: 'Painter', حداد: 'Blacksmith',
  // إشعارات/أخطاء نظام (EN residue 2026-12-15)
  تم: 'Done', إشعار: 'Notification', إشعارات: 'Notifications',
  طلب: 'Order', طلبات: 'Orders', حجوزات: 'Bookings',
  تأكيد: 'Confirmation', مؤكد: 'Confirmed', إلغاء: 'Cancellation',
  ملغي: 'Cancelled', رفض: 'Rejection', مرفوض: 'Rejected',
  قبول: 'Acceptance', مقبول: 'Accepted', اعتماد: 'Approval',
  معتمد: 'Approved', دفع: 'Payment', مدفوع: 'Paid', استرداد: 'Refund',
  إيصال: 'Receipt', مبلغ: 'Amount', جنيه: 'EGP', عمولة: 'Commission',
  اشتراك: 'Subscription', مستحقات: 'Dues',
  مندوب_توصيل: 'Courier', مهمة: 'Task',
  مهام: 'Tasks', تذكرة: 'Ticket', بلاغ: 'Report', إعلان: 'Ad',
  إعلانات: 'Ads', صلاحية: 'Permission', صلاحيات: 'Permissions',
  فريق: 'Team', حساب: 'Account', حسابك: 'Your account',
  كلمة: 'Word', المرور: 'Password', تسجيل: 'Registration',
  دخول: 'Sign-in', خروج: 'Sign-out', جلسة: 'Session',
  خطأ: 'Error', صحيح: 'Valid', غير: 'Not', موجود: 'Found',
  متاح: 'Available', منصة: 'Platform', إدارة: 'Management',
  مالك: 'Owner', عميل: 'Customer', تاجر: 'Vendor',
  نشاطك: 'Your business', طلبك: 'Your order', حجزك: 'Your booking',
  حاول: 'Try', مرة: 'Time', أخرى: 'Again',
  لحظات: 'Moments', انتظر: 'Wait', راجع: 'Review',
  البيانات: 'Data', بيانات: 'Data', صفحة: 'Page',
  حدث: 'Occurred', داخلي: 'Internal', خادم: 'Server',
  مشغولة: 'Busy', الآن: 'Now', دلوقتي: 'Now',
  لازم: 'Must', أولا: 'First', أولًا: 'First',
  // أفعال شائعة في الإشعارات
  استلم: 'Received', وصل: 'Arrived', أرسل: 'Sent', تم_إرسال: 'Sent',
  حدث_تغيير: 'Changed', تغير: 'Changed', تغيّر: 'Changed',
  انتهى: 'Ended', بدأ: 'Started', جاري: 'In progress',
  قيد: 'Under', مراجعة: 'Review', تنفيذ: 'Execution',
  تسليم: 'Delivery', استلام: 'Pickup',
};

function normKey(s: string): string {
  return s.replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').toLowerCase().trim();
}

const WORDS_NORM = new Map<string, string>();
for (const [ar, en] of Object.entries(WORDS)) WORDS_NORM.set(normKey(ar), en);
const PHRASES_NORM = PHRASES
  .map(([ar, en]) => [normKey(ar), en] as [string, string])
  .sort((a, b) => b[0].length - a[0].length);
const EN_TO_AR = new Map<string, string>();
for (const [ar, en] of [...PHRASES, ...Object.entries(WORDS)]) {
  const k = en.toLowerCase();
  if (!EN_TO_AR.has(k)) EN_TO_AR.set(k, ar.replace(/_.*$/, ''));
}
const EN_PHRASES = [...EN_TO_AR.entries()]
  .filter(([en]) => en.includes(' '))
  .sort((a, b) => b[0].length - a[0].length);

const CHAR_EN: Record<string, string> = {
  ا: 'a', أ: 'a', إ: 'i', آ: 'a', ب: 'b', ت: 't', ث: 'th', ج: 'j',
  ح: 'h', خ: 'kh', د: 'd', ذ: 'z', ر: 'r', ز: 'z', س: 's', ش: 'sh',
  ص: 's', ض: 'd', ط: 't', ظ: 'z', ع: "'", غ: 'gh', ف: 'f', ق: 'q',
  ك: 'k', ل: 'l', م: 'm', ن: 'n', ه: 'h', ة: 'a', و: 'w', ؤ: 'w',
  ي: 'y', ى: 'a', ئ: 'y', ء: "'", 'َ': 'a', 'ُ': 'u', 'ِ': 'i',
  'ْ': '', 'ً': 'an', 'ٌ': 'un', 'ٍ': 'in', 'ـ': '',
};

/** نطق كلمة عربية بحروف لاتينية (أسماء/ماركات — لا ترجمة معنى). */
export function transliterateArWord(word: string): string {
  let w = word.trim();
  if (!w || !/[؀-ۿ]/.test(w)) return w;
  let prefix = '';
  if (w.startsWith('ال') && w.length > 3) { prefix = 'Al-'; w = w.slice(2); }
  else if (w.startsWith('وال') && w.length > 4) { prefix = 'Wal-'; w = w.slice(3); }
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    if (ch === 'ّ') { if (out) out += out[out.length - 1]; continue; }
    if (ch === 'ي' && w[i + 1] === 'ة' && i === w.length - 2) { out += 'ya'; i++; continue; }
    out += CHAR_EN[ch] ?? ch;
  }
  out = out.replace(/''/g, "'").replace(/^'+/, '').replace(/'+$/, '');
  if (!out) return prefix.replace(/-$/, '');
  return prefix + out.charAt(0).toUpperCase() + out.slice(1);
}

export function detectContentLang(text?: string | null): 'ar' | 'en' | 'none' {
  const s = String(text ?? '');
  const ar = (s.match(/[؀-ۿ]/g) ?? []).length;
  const en = (s.match(/[A-Za-z]/g) ?? []).length;
  if (!ar && !en) return 'none';
  return ar >= en ? 'ar' : 'en';
}

/** أرقام عربية مشرقية -> غربية (القيمة نفسها، الشكل بس). */
function westernDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

export function translateArToEn(text?: string | null): string {
  const src = String(text ?? '').trim();
  if (!src) return '';
  if (!/[؀-ۿ]/.test(src)) return src;
  // عبارات أولًا على النص المطبع، مع الحفاظ على الفواصل والأرقام.
  let work = ` ${normKey(src)} `;
  const slots: string[] = [];
  for (const [ar, en] of PHRASES_NORM) {
    const needle = ` ${ar} `;
    while (work.includes(needle)) {
      const idx = slots.length;
      slots.push(en);
      work = work.replace(needle, ` \u0001${idx}\u0002 `);
    }
  }
  const out = work.trim().split(/\s+/).map((tok) => {
    const m = tok.match(/^\u0001(\d+)\u0002([.,،:;!?؟()\-/]*)$/);
    if (m) return slots[Number(m[1])] + m[2].replace(/،/g, ',').replace(/؟/g, '?');
    // فصل علامات الترقيم عن الكلمة
    const pm = tok.match(/^([("«]*)(.*?)([)"».,،:;!?؟\-/]*)$/);
    const lead = pm?.[1] ?? ''; const core = pm?.[2] ?? tok;
    const trail = (pm?.[3] ?? '').replace(/،/g, ',').replace(/؟/g, '?');
    if (!core) return lead + trail;
    if (!/[؀-ۿ]/.test(core)) return lead + westernDigits(core) + trail;
    const bare = core.startsWith('ال') && core.length > 3 ? core.slice(2) : core;
    const hit = WORDS_NORM.get(normKey(core)) ?? WORDS_NORM.get(normKey(bare));
    if (hit) return lead + hit + trail;
    // «بالـ/للـ/والـ» + كلمة معروفة
    const pref = core.match(/^(بال|لل|وال|فال)(.+)$/);
    if (pref) {
      const h2 = WORDS_NORM.get(normKey(pref[2]));
      if (h2) return lead + h2 + trail;
    }
    return lead + transliterateArWord(core) + trail;
  }).join(' ');
  return westernDigits(out).replace(/\s+/g, ' ').trim();
}

export function translateEnToAr(text?: string | null): string {
  const src = String(text ?? '').trim();
  if (!src) return '';
  if (!/[A-Za-z]/.test(src)) return src;
  let work = ` ${src.toLowerCase()} `;
  const slots: string[] = [];
  for (const [en, ar] of EN_PHRASES) {
    const needle = ` ${en} `;
    while (work.includes(needle)) {
      const idx = slots.length;
      slots.push(ar);
      work = work.replace(needle, ` \u0001${idx}\u0002 `);
    }
  }
  const out = work.trim().split(/\s+/).map((tok) => {
    const m = tok.match(/^\u0001(\d+)\u0002([.,:;!?()\-/]*)$/);
    if (m) return slots[Number(m[1])] + m[2];
    const pm = tok.match(/^([("]*)(.*?)([)".,:;!?\-/]*)$/);
    const lead = pm?.[1] ?? ''; const core = pm?.[2] ?? tok; const trail = pm?.[3] ?? '';
    if (!core) return lead + trail;
    const hit = EN_TO_AR.get(core.toLowerCase());
    // مجهول = ماركة/اسم علم: يفضل كما كتبه صاحبه بحروفه الأصلية.
    if (!hit) {
      const orig = src.split(/\s+/).find(
        (w) => w.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
          === core.replace(/[^A-Za-z0-9]/g, '').toLowerCase());
      return lead + (orig ? orig.replace(/^[("]+|[)".,:;!?\-/]+$/g, '') : core) + trail;
    }
    return lead + hit + trail;
  }).join(' ');
  return out.replace(/\s+/g, ' ').trim();
}

export interface BilingualPair { ar: string; en: string }

/** النسخة الإنجليزية من نص أصلي: عربي يُترجم، وإنجليزي/أرقام
 *  يفضل حرفيًا كما كتبه صاحبه (هو نفسه النسخة الإنجليزية). */
function englishVersionOf(primary: string): string {
  return detectContentLang(primary) === 'ar'
    ? translateArToEn(primary)
    : primary;
}

/**
 * زوج (أصلي، إنجليزي) من إدخال صاحب المحتوى: الأصل يفضل حرفيًا
 * في حقله (`primaryField`: nameAr/title/description...) مهما كانت
 * لغته — لا يُنقل ولا يُستبدل بترجمته أبدًا (وظيفة عنوانها
 * 'R2 owner job N' ترجع بنفس العنوان، لا 'R2 owner وظيفة N').
 * الترجمة وحدها تسكن الحقل المنفصل `enField`. لو صاحب المحتوى
 * كتب الاتنين بنفسه يفضلوا كما هم. الحقل الأصلي الفاضي بس هو
 * اللي يتملى من الإنجليزي المكتوب وحده (أصله محفوظ في حقل
 * الإنجليزي، والترجمة العربية تتملى في الأصلي الفاضي).
 */
export function bilingualPair(
  primaryField?: string | null, enField?: string | null,
): BilingualPair {
  const primaryIn = String(primaryField ?? '').trim();
  const enIn = String(enField ?? '').trim();
  if (primaryIn && enIn) return { ar: primaryIn, en: enIn };
  if (enIn && !primaryIn) {
    return detectContentLang(enIn) === 'ar'
      ? { ar: enIn, en: translateArToEn(enIn) }
      : { ar: translateEnToAr(enIn), en: enIn };
  }
  if (!primaryIn) return { ar: '', en: '' };
  return { ar: primaryIn, en: englishVersionOf(primaryIn) };
}

/**
 * تحديث زوج موجود: تعديل صاحب المحتوى اليدوي لأي جهة يفضل،
 * والجهة التانية تتجدد بس لو كانت مولدة تلقائيًا من الأصل القديم
 * (أو فاضية) — تعديل يدوي سابق لا يُمسح أبدًا. مسح جهة = إعادة توليد.
 */
export function resolveBilingualUpdate(
  oldAr: string | null | undefined, oldEn: string | null | undefined,
  newAr: string | null | undefined, newEn: string | null | undefined,
): BilingualPair {
  const oAr = String(oldAr ?? '').trim(); const oEn = String(oldEn ?? '').trim();
  const arProvided = newAr !== undefined && newAr !== null;
  const enProvided = newEn !== undefined && newEn !== null;
  const nAr = arProvided ? String(newAr).trim() : oAr;
  const nEn = enProvided ? String(newEn).trim() : oEn;
  // الجهتان مرسلتان لكن واحدة لم تتغير = تعديل جهة واحدة فعليًا
  // (نموذج التعديل يرسل الكل) — لا تعامل الثابتة كتعديل يدوي جديد.
  if (arProvided && enProvided && nAr !== oAr && nEn !== oEn) {
    return bilingualPair(nAr, nEn);
  }
  if (arProvided && nAr !== oAr) {
    if (!nAr) return { ar: '', en: nEn };
    // الأصل الجديد يفضل حرفيًا في حقله أيًا كانت لغته؛ الإنجليزي
    // يتجدد بس لو كان مولدًا تلقائيًا (أو صف قديم كان الأصل
    // الإنجليزي فيه منقولًا لحقل الإنجليزي والعربي ترجمته).
    const enWasAuto = !oEn || oEn === englishVersionOf(oAr)
      || (!!oEn && oAr === translateEnToAr(oEn));
    return { ar: nAr, en: enWasAuto ? englishVersionOf(nAr) : oEn };
  }
  if (enProvided && nEn !== oEn) {
    // تعديل الترجمة اليدوي لا يمس الأصل أبدًا: لا يُعاد ترجمته
    // عكسيًا فوق الحقل الأصلي. مسحها = إعادة توليد من الأصل.
    if (!nEn) return { ar: nAr, en: nAr ? englishVersionOf(nAr) : '' };
    return { ar: nAr, en: nEn };
  }
  // بلا تغيير نصي: املأ الناقص بس (صفوف قديمة قبل الميزة).
  return bilingualPair(nAr, nEn);
}

/** أزواج حقول المحتوى على أي كيان: [حقل عربي/أصلي, حقل إنجليزي]. */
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
];

/**
 * يطبق الترجمة على كيان قبل الحفظ: كل زوج موجود فعليًا على الكيان
 * (الحقل الإنجليزي معرف في الكيان) يُحسم. أسماء الأشخاص لا تمر
 * هنا: لا زوج لها (User.name/Courier.name بلا حقل إنجليزي).
 */
export function applyContentI18n(
  entity: Record<string, unknown>,
  old?: Record<string, unknown> | null,
): void {
  for (const [arKey, enKey] of CONTENT_I18N_PAIRS) {
    if (!(enKey in entity) && !(old && enKey in old)) continue;
    if (!(arKey in entity) && !(old && arKey in old)) continue;
    const curAr = entity[arKey] as string | null | undefined;
    const curEn = entity[enKey] as string | null | undefined;
    if (typeof curAr !== 'string' && curAr != null) continue;
    if (typeof curEn !== 'string' && curEn != null) continue;
    if (!String(curAr ?? '').trim() && !String(curEn ?? '').trim()) continue;
    const pair = old
      ? resolveBilingualUpdate(
        old[arKey] as string | null, old[enKey] as string | null, curAr, curEn)
      : bilingualPair(curAr, curEn);
    // الأصل المكتوب لا يُعاد كتابته أبدًا (حرفيًا كما أُرسل،
    // بمسافاته وحالته) — يتملى بس لو كان فاضيًا والترجمة وحدها
    // موجودة. ولا يُكتب فوق قيمة مخزنة مطابقة في تحديث جزئي.
    if (pair.ar && !String(curAr ?? '').trim()
      && !(curAr == null && !(arKey in entity) && old
        && pair.ar === String(old[arKey] ?? '').trim())) {
      entity[arKey] = pair.ar;
    }
    // الترجمة تسكن حقلها المنفصل؛ المكتوبة يدويًا تفضل حرفيًا،
    // والمولدة/المجددة بس هي اللي تُكتب. حقل حاضر بقيمة null في
    // كيان كامل يُحفظ يتملى، وحقل غائب في تحديث جزئي لا يُلمس.
    if (pair.en && pair.en !== String(curEn ?? '').trim()
      && !(curEn == null && !(enKey in entity) && old
        && pair.en === String(old[enKey] ?? '').trim())) {
      entity[enKey] = pair.en;
    }
  }
}
