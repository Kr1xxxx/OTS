#!/usr/bin/env node
// 一句话识别（myTaskParseQuick）：日期、时间、优先级、分类、重复从一行字里认出来，剩下的是标题；
// 认不准的宁可不认；点过「×」的留在标题里。页面里的函数单独拿出来跑，「今天」和「现在」都由测试给。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { html, extractFunction } = require('./helpers/page-source');

// 2026-12-23 是周三。日期的写法（「今年不带年份」）也按这一天算。
const fixed = Date.parse('2026-12-23T10:30:00');
class FixedDate extends Date { constructor(...args) { super(...(args.length ? args : [fixed])); } }
const context = vm.createContext({ Date:FixedDate });
const constant = name => html.match(new RegExp(`^const ${name} = .*;$`, 'm'))[0].replace('const', 'var');
['datePickerWeekdays', 'myTaskPriorityNames', 'myTaskRepeatNames', 'myTaskNumberPattern', 'myTaskNotDay'].forEach(name => vm.runInContext(constant(name), context));
[
  'datePickerIso', 'datePickerToday', 'datePickerParts', 'shiftPickerDate', 'costDaysBetween', 'subscriptionShortDate', 'myTaskDayText',
  'myTaskNumber', 'firstMyTaskMatch', 'findMyTaskTime', 'comingMyTaskWeekday', 'comingMyTaskDate', 'endOfMyTaskMonth', 'nextMyTaskMonthDay', 'myTaskRepeatStart',
  'findMyTaskDays', 'findMyTaskDate', 'findMyTaskRepeat', 'myTaskParseQuick', 'parseMyTaskTime'
].forEach(name => vm.runInContext(extractFunction(name), context));
const parse = (text, { today = '2026-12-23', now = '10:30', ...more } = {}) => JSON.parse(JSON.stringify(context.myTaskParseQuick(text, today, now, more)));

// 只写认出来的几样，别的都应该是空的。
function check(text, expected, options) {
  const { found, ...task } = parse(text, options);
  assert.deepEqual(task, { title:text, dueOn:'', dueTime:'', priority:0, category:'', repeat:'', ...expected }, text);
  return found;
}
const day = (word, dueOn, options) => check(`${word} 交报告`, { title:'交报告', dueOn }, options);

// 日期。
day('今天', '2026-12-23');
day('今晚', '2026-12-23');
day('明天', '2026-12-24');
day('明早', '2026-12-24');
day('明晚', '2026-12-24');
day('后天', '2026-12-25');
day('大后天', '2026-12-26');
// 星期：接下来的那一个，今天也算；「下周」是下一个周一开始的那一周。
day('周三', '2026-12-23');
day('周二', '2026-12-29');
day('星期五', '2026-12-25');
day('礼拜天', '2026-12-27');
day('周日', '2026-12-27');
day('下周一', '2026-12-28');
day('下周三', '2026-12-30');
day('下周日', '2027-01-03');
day('下个星期五', '2027-01-01');
day('下下周一', '2027-01-04');
day('下周一', '2026-12-28', { today:'2026-12-27' });
day('下周日', '2027-01-03', { today:'2026-12-27' });
day('下周一', '2027-01-04', { today:'2026-12-28' });
// 几月几号：今年的，过了就是明年。
day('12月25日', '2026-12-25');
day('12月23号', '2026-12-23');
day('12月22号', '2027-12-22');
day('2月3日', '2027-02-03');
day('十二月三十一号', '2026-12-31');
day('2027年1月5日', '2027-01-05');
day('12/25', '2026-12-25');
day('1/5', '2027-01-05');
day('2月29日', '2028-02-29');
// 带年份的：明年、后年、27年。年份说在前头的不能丢下，以前「明年12月25日」记成今年的，标题里剩一个「明年」。
day('明年12月25日', '2027-12-25');
day('明年1月5号', '2027-01-05');
day('明年的1月5日', '2027-01-05');
day('明年 1月5日', '2027-01-05');
day('后年1月1日', '2028-01-01');
day('大后年1月1日', '2029-01-01');
day('今年12月31日', '2026-12-31');
day('27年3月8日', '2027-03-08');
// 几月底：那个月的最后一天，以前「3月底」记成这个月底，标题里剩一个「3」。
day('12月底', '2026-12-31');
day('1月底', '2027-01-31');
day('二月底', '2027-02-28');
day('11月底', '2027-11-30');
day('明年3月底', '2027-03-31');
day('2028年2月底', '2028-02-29');
day('11月底', '2026-11-30', { today:'2026-11-30' });
day('3 月 8 日', '2027-03-08');
day('3月 8日', '2027-03-08');
// 几号和星期几挨着写的是同一天，按几号算。以前先认星期几，「1月8日（周五）」记成这个周五，标题里剩一个「1月8日（）」。
day('1月8日（周五）', '2027-01-08');
day('1月8日周五', '2027-01-08');
day('周五 1月8日', '2027-01-08');
day('下下周五(1月8日)', '2027-01-08');
day('5号（周二）', '2027-01-05');
day('明天（周四）', '2026-12-24');
check('周五 交12月20日的账', { title:'交12月20日的账', dueOn:'2026-12-25' });
// 对不上，星期几又写在前面：后面的不是日子。V3.238 把「周五 3号样衣」记成 3 号。日期写在前面、写在括号里的还是按日期算。
check('周五 3号样衣 寄出', { title:'3号样衣 寄出', dueOn:'2026-12-25' });
check('周五 12月20日的款 核对', { title:'12月20日的款 核对', dueOn:'2026-12-25' });
check('1月8日 周三 开会', { title:'周三 开会', dueOn:'2027-01-08' });
check('周三（1月8日）开会', { title:'周三（）开会', dueOn:'2027-01-08' });
check('明天 周五的单', { title:'周五的单', dueOn:'2026-12-24' });
// 星期几后面跟着「到货」「一起」：以前当成「周一到…」「周一三五」，哪天都不认。
check('周五到货 点数', { title:'到货 点数', dueOn:'2026-12-25' });
check('下周一到岗', { title:'到岗', dueOn:'2026-12-28' });
check('周五到2号仓 提货', { title:'到2号仓 提货', dueOn:'2026-12-25' });
check('周一到日本出差', { title:'到日本出差', dueOn:'2026-12-28' });
check('周五一起吃饭', { title:'一起吃饭', dueOn:'2026-12-25' });
check('周一三个客户来访', { title:'三个客户来访', dueOn:'2026-12-28' });
check('周五和客户开会', { title:'和客户开会', dueOn:'2026-12-25' });
// 后面又说到一天，多半是跟谁、是哪天的事：按前面那天。
check('今天跟明天来的客户 确认酒店', { title:'跟明天来的客户 确认酒店', dueOn:'2026-12-23' });
check('周四 周五的会议 准备资料', { title:'周五的会议 准备资料', dueOn:'2026-12-24' });
check('明天到2号航站楼 接客户', { title:'到2号航站楼 接客户', dueOn:'2026-12-24' });
check('周五跟2号工厂 确认交期', { title:'跟2号工厂 确认交期', dueOn:'2026-12-25' });
// 几号后面的字：带月份的都是日子，没带的看是东西（3号楼、3号馆）还是事情（线上会议、房租）。「12月20日订单」是那天的单。
check('1月8日客户来访', { title:'客户来访', dueOn:'2027-01-08' });
check('1月8日仓库盘点', { title:'仓库盘点', dueOn:'2027-01-08' });
check('8号线上会议', { title:'线上会议', dueOn:'2027-01-08' });
check('8号房租', { title:'房租', dueOn:'2027-01-08' });
check('1/8 日语课', { title:'日语课', dueOn:'2027-01-08' });
check('8号客户付尾款', { title:'客户付尾款', dueOn:'2027-01-08' });
check('1号元旦放假', { title:'元旦放假', dueOn:'2027-01-01' });
// 单号后面用一横接着日期的，日期要认。
check('1203-3月8日 发货', { title:'1203- 发货', dueOn:'2027-03-08' });
// 几号：这个月的，过了就是下个月；没有这一天的月份跳过去。
day('25号', '2026-12-25');
day('20号', '2027-01-20');
day('5日', '2027-01-05');
day('31号', '2027-01-31', { today:'2027-01-31' });
day('30号', '2027-03-30', { today:'2027-01-31' });
day('下个月5号', '2027-01-05');
day('下月31号', '2027-02-28', { today:'2027-01-15' });
day('3天后', '2026-12-26');
day('三天后', '2026-12-26');
day('10天后', '2027-01-02');
day('两周后', '2027-01-06');
day('月底', '2026-12-31');
day('下个月底', '2027-01-31');
day('1月末', '2027-01-31');

// 时间。没说哪天就是今天，今天这个点过了就是明天。
const at = (word, dueTime, dueOn = '2026-12-24') => check(`明天${word}开会`, { title:'开会', dueOn, dueTime });
at('14:00', '14:00');
at('9:05', '09:05');
at('上午9点', '09:00');
at('早上8点半', '08:30');
at('中午12点', '12:00');
at('中午1点', '13:00');
at('下午3点', '15:00');
at('下午三点', '15:00');
at('下午3:30', '15:30');
at('下午3点15分', '15:15');
at('晚上8点', '20:00');
at('晚上12点', '23:59');
at('3点', '15:00');
at('6点半', '18:30');
at('7点', '07:00');
at('15点', '15:00');
at('12点', '12:00');
check('今晚8点 看电影', { title:'看电影', dueOn:'2026-12-23', dueTime:'20:00' });
check('明早九点去机场', { title:'去机场', dueOn:'2026-12-24', dueTime:'09:00' });
check('明晚 回邮件 7点半', { title:'回邮件', dueOn:'2026-12-24', dueTime:'19:30' });
check('下午3点打电话', { title:'打电话', dueOn:'2026-12-23', dueTime:'15:00' });
check('9点打电话', { title:'打电话', dueOn:'2026-12-24', dueTime:'09:00' });
check('10:30 打电话', { title:'打电话', dueOn:'2026-12-23', dueTime:'10:30' });
check('周三三点开会', { title:'三点开会', dueOn:'2026-12-23' });
// 「晚8点」「早8点」和「晚上8点」「早上8点」一样。以前「周五晚8点」记成早上 8 点，标题里剩一个「晚」；「晚一点」不是时间。
at('晚8点', '20:00');
at('晚八点半', '20:30');
at('早9:30', '09:30');
check('周五晚8点 直播', { title:'直播', dueOn:'2026-12-25', dueTime:'20:00' });
check('每晚10点 吃药', { title:'吃药', repeat:'daily', dueOn:'2026-12-23', dueTime:'22:00' });
check('明天晚一点 出门', { title:'晚一点 出门', dueOn:'2026-12-24' });
// 「最晚」「提早」的晚、早不是晚上、早上：V3.238 把「最晚9点」记成晚上 9 点，标题里剩一个「最」。「一早」「一大早」就是早上。
check('最晚9点 交报告', { title:'最晚 交报告', dueOn:'2026-12-24', dueTime:'09:00' });
check('周五最晚5点 交报告', { title:'最晚 交报告', dueOn:'2026-12-25', dueTime:'17:00' });
check('提早9点 出发', { title:'提早 出发', dueOn:'2026-12-24', dueTime:'09:00' });
check('最晚今晚8点 交报告', { title:'最晚 交报告', dueOn:'2026-12-23', dueTime:'20:00' });
check('明天一大早6点 去机场', { title:'去机场', dueOn:'2026-12-24', dueTime:'06:00' });
// 「今早」和「明早」一样是哪天加早上；V3.238 起只拿走「早」，标题里剩一个「今」。「大早」整个拿走，不剩「大」。
check('今早8点 开会', { title:'开会', dueOn:'2026-12-23', dueTime:'08:00' }, { now:'07:00' });
check('今早 寄样品', { title:'寄样品', dueOn:'2026-12-23' });
check('周一大早6点 出发', { title:'出发', dueOn:'2026-12-28', dueTime:'06:00' });
// 「稍晚」「很晚」「比较晚」「稍早」的晚、早也是前一个字的，留在标题里；几点还是晚上的、早上的。1 到 4 点没有晚上的，算下午。
check('稍晚8点 回电话', { title:'稍晚 回电话', dueOn:'2026-12-23', dueTime:'20:00' });
check('明天很晚11点 到机场', { title:'很晚 到机场', dueOn:'2026-12-24', dueTime:'23:00' });
check('明天比较晚 9点 到酒店', { title:'比较晚 到酒店', dueOn:'2026-12-24', dueTime:'21:00' });
check('稍晚八点半 直播', { title:'稍晚 直播', dueOn:'2026-12-23', dueTime:'20:30' });
check('稍晚3点 回电话', { title:'稍晚 回电话', dueOn:'2026-12-23', dueTime:'15:00' });
check('周五稍早6点 到', { title:'稍早 到', dueOn:'2026-12-25', dueTime:'06:00' });
check('明天稍晚一点 回电话', { title:'稍晚一点 回电话', dueOn:'2026-12-24' });
// 「大」前面还有字，就是那个词的：加拿大、老大。
check('加拿大早8点 打电话', { title:'加拿大 打电话', dueOn:'2026-12-24', dueTime:'08:00' });
check('明天老大早9点 到公司', { title:'老大 到公司', dueOn:'2026-12-24', dueTime:'09:00' });
check('明天大早上7点 去机场', { title:'去机场', dueOn:'2026-12-24', dueTime:'07:00' });
// 「明早带一点样品」的一点是一些，不是 1 点；紧跟在「明早」后面的才是几点。
check('明早带一点样品', { title:'带一点样品', dueOn:'2026-12-24' });
check('明早早一点 出发', { title:'早一点 出发', dueOn:'2026-12-24' });
check('今早有两点要确认', { title:'有两点要确认', dueOn:'2026-12-23' });
check('明早四点 去机场', { title:'去机场', dueOn:'2026-12-24', dueTime:'04:00' });
// 「今晚上8点」的上是「晚上」的；「今晚上线」「明早上班」不是。
check('今晚上8点 吃饭', { title:'吃饭', dueOn:'2026-12-23', dueTime:'20:00' });
check('明早上九点半开会', { title:'开会', dueOn:'2026-12-24', dueTime:'09:30' });
check('明晚上 理货', { title:'理货', dueOn:'2026-12-24' });
check('今晚上线新产品', { title:'上线新产品', dueOn:'2026-12-23' });
check('明早上班先回邮件', { title:'上班先回邮件', dueOn:'2026-12-24' });
// 看着像、本来就认对的。
check('周五晚8点 聚餐', { title:'聚餐', dueOn:'2026-12-25', dueTime:'20:00' });
check('早8点 晨会', { title:'晨会', dueOn:'2026-12-24', dueTime:'08:00' });
check('今晚8点 吃饭', { title:'吃饭', dueOn:'2026-12-23', dueTime:'20:00' });

// 优先级、分类。
check('回邮件 !高', { title:'回邮件', priority:3 });
check('！中 回邮件', { title:'回邮件', priority:2 });
check('回邮件!低', { title:'回邮件', priority:1 });
check('寄样品 #工作', { title:'寄样品', category:'工作' });
// 「#1203」是订单号，后面连着字也不是分类。
check('明天催#1203尾款', { title:'催#1203尾款', dueOn:'2026-12-24' });
check('订机票 #2027展会', { title:'订机票', category:'2027展会' });
check('#家里 换灯泡', { title:'换灯泡', category:'家里' });

// 重复：带着星期几、几号的，日期也定了；没带的从今天开始。
check('每天 吃药', { title:'吃药', repeat:'daily', dueOn:'2026-12-23' });
check('每天9点吃药', { title:'吃药', repeat:'daily', dueOn:'2026-12-24', dueTime:'09:00' });
check('工作日 打卡', { title:'打卡', repeat:'weekdays', dueOn:'2026-12-23' });
check('每个工作日打卡', { title:'打卡', repeat:'weekdays', dueOn:'2026-12-28' }, { today:'2026-12-26' });
check('每周 写周报', { title:'写周报', repeat:'weekly', dueOn:'2026-12-23' });
check('每周五下午4点写周报', { title:'写周报', repeat:'weekly', dueOn:'2026-12-25', dueTime:'16:00' });
check('每周三9点例会', { title:'例会', repeat:'weekly', dueOn:'2026-12-30', dueTime:'09:00' });
check('每月10号交房租', { title:'交房租', repeat:'monthly', dueOn:'2027-01-10' });
check('每月 对账 25号', { title:'对账', repeat:'monthly', dueOn:'2026-12-25' });
check('每月末 对账', { title:'对账', repeat:'monthly', dueOn:'2026-12-31' });
// 「每周日报」是每周交日报；「每周五报价」以前也照这样拆，从今天开始，标题里剩一个「五报价」。
check('每周日报 提交', { title:'日报 提交', repeat:'weekly', dueOn:'2026-12-23' });
check('每周五报价', { title:'报价', repeat:'weekly', dueOn:'2026-12-25' });
check('每周五到货 点数', { title:'到货 点数', repeat:'weekly', dueOn:'2026-12-25' });
check('每周五一起吃饭', { title:'一起吃饭', repeat:'weekly', dueOn:'2026-12-25' });
check('每周一次 复盘', { title:'复盘', repeat:'weekly', dueOn:'2026-12-23' });
check('每月最后一天对账', { title:'对账', repeat:'monthly', dueOn:'2026-12-31' });
check('每年3月8日 体检', { title:'体检', repeat:'yearly', dueOn:'2027-03-08' });
// 轮到的那一天这个月没有：截止日是月末，repeatOn 写着本来的几号，以后有 31 号的月份还是 31 号。
check('每月底对账', { title:'对账', repeat:'monthly', dueOn:'2026-11-30', repeatOn:'2026-11-31' }, { today:'2026-11-20' });
check('每月底9点对账', { title:'对账', repeat:'monthly', dueOn:'2026-12-31', dueTime:'09:00' }, { today:'2026-11-30' });
check('每月底9点对账', { title:'对账', repeat:'monthly', dueOn:'2027-02-28', dueTime:'09:00', repeatOn:'2027-02-31' }, { today:'2027-01-31' });
check('每月31号9点交租', { title:'交租', repeat:'monthly', dueOn:'2027-02-28', dueTime:'09:00', repeatOn:'2027-02-31' }, { today:'2027-01-31' });
check('每月9点对账', { title:'对账', repeat:'monthly', dueOn:'2027-02-28', dueTime:'09:00', repeatOn:'2027-02-31' }, { today:'2027-01-31' });
check('每年2月29日9点体检', { title:'体检', repeat:'yearly', dueOn:'2029-02-28', dueTime:'09:00', repeatOn:'2029-02-29' }, { today:'2028-02-29' });
check('每月底对账 明天', { title:'对账', repeat:'monthly', dueOn:'2026-11-21' }, { today:'2026-11-20' });
check('每月 对账', { title:'对账', repeat:'monthly', dueOn:'2026-12-28' }, { today:'2026-12-31', day:'2026-12-28' });

// 一起写。
const found = check('明天下午3点 交报告 !高 #工作', { title:'交报告', dueOn:'2026-12-24', dueTime:'15:00', priority:3, category:'工作' });
assert.deepEqual(found, [
  { kind:'date', text:'明天', label:'12月24日 周四' }, { kind:'time', text:'下午3点', label:'15:00' },
  { kind:'priority', text:'!高', label:'优先级 高' }, { kind:'category', text:'#工作', label:'分类 工作' }
]);
assert.deepEqual(check('每周五 写周报', { title:'写周报', repeat:'weekly', dueOn:'2026-12-25' }), [{ kind:'repeat', text:'每周五', label:'每周 · 12月25日 周五起' }]);
assert.deepEqual(check('下午3点打电话', { title:'打电话', dueOn:'2026-12-23', dueTime:'15:00' }), [{ kind:'time', text:'下午3点', label:'今天 15:00' }]);
// 认出来的从标题里拿掉：空格收拢，中文中间不多空格，英文单词不粘在一起，前后的标点不留，后面的「的」一起去掉。
check('给工厂明天回电话', { title:'给工厂回电话', dueOn:'2026-12-24' });
check('买菜 明天 带袋子', { title:'买菜 带袋子', dueOn:'2026-12-24' });
check('call明天Bob', { title:'call Bob', dueOn:'2026-12-24' });
check('明天，交报告', { title:'交报告', dueOn:'2026-12-24' });
check('准备周五的选品会', { title:'准备选品会', dueOn:'2026-12-25' });
check('25号之前发货', { title:'发货', dueOn:'2026-12-25' });
check('下午3点前寄出', { title:'寄出', dueOn:'2026-12-23', dueTime:'15:00' });
check('周五前台值班', { title:'前台值班', dueOn:'2026-12-25' });
check('明天前往广州', { title:'前往广州', dueOn:'2026-12-24' });
check('明天前期准备', { title:'前期准备', dueOn:'2026-12-24' });
// 后面空一格、写在最后，也一样去掉。以前标题里剩一个「前」「之前」「的」。
check('周五前 交报告', { title:'交报告', dueOn:'2026-12-25' });
check('月底之前 付款', { title:'付款', dueOn:'2026-12-31' });
check('交报告 周五以前', { title:'交报告', dueOn:'2026-12-25' });
check('下午3点前 寄出', { title:'寄出', dueOn:'2026-12-23', dueTime:'15:00' });
check('每月25号前 交税', { title:'交税', repeat:'monthly', dueOn:'2026-12-25' });
check('明天的 会', { title:'会', dueOn:'2026-12-24' });
// 一段时间：没有地方记结束，时间留在标题里，日期照样认。
check('明天下午3点到5点开会', { title:'下午3点到5点开会', dueOn:'2026-12-24' });
check('明天 11:00-12:00 开会', { title:'11:00-12:00 开会', dueOn:'2026-12-24' });
check('明天3点半到5点开会', { title:'3点半到5点开会', dueOn:'2026-12-24' });
check('明天早9点到晚6点 展会', { title:'早9点到晚6点 展会', dueOn:'2026-12-24' });
// 不止一天的整段留着，别处说清楚的照样认。
check('1月8日-1月10日 展会 周五前 订酒店 9点', { title:'1月8日-1月10日 展会 订酒店', dueOn:'2026-12-25', dueTime:'09:00' });
check('周一到周五 每天9点 打卡', { title:'周一到周五 打卡', repeat:'daily', dueOn:'2026-12-24', dueTime:'09:00' });
check('周一到周五 9点 打卡', { title:'周一到周五 打卡', dueOn:'2026-12-30', dueTime:'09:00' }, { day:'2026-12-30' });

// 不认的：不是日期、不是时间的；一处不止一天的；全是认得出的字（整句就是标题）。
[
  '交报告', '明天', '每天', '周一到周五值班', '每周一三五健身', '上周三的账', '去年12月25日的账', '前年1月5日的单', '去年3月底的账', '上月底的账', '上个月底的账', '寄到3号楼', '给3号客户报价', '25号到30号出差', '12月25日至28日放假', '3月8日-3月10日 展会', '12月28日至1月3日放假', '1月底到2月初放假', '昨晚8点的通话', '12/25-12/28 放假', '9点5个人开会', '下午3点15分到4点开会', '坐10号线', '第3点写错了', '提3点意见', '有三点建议',
  // 不止一天又带着几点的：哪天都没认，几点也不认，以前会记到今天。
  '周一到周五 下午3点 开会', '1月8日-1月10日 下午3点 展会', '8-10号 9点 培训', '1/8-1/10 10点 展会', '每周一三五 9点 健身', '周一-周五 出差', '周一到下周三 出差', '周五到8号 出差',
  '每周一和周四 发货', '每周六周日 加班', '每月5号和20号 发工资', '每月5-10号 对账', '每年1月5日和7月5日 体检', '每周三次 健身', '每周三四次 健身', '每周三个视频', '一周三次 健身', '每月初 对账', '每月上旬 对账',
  '3号馆 见客户', '2号会议室 开会', '3号库 提货', '2号航站楼 接客户', '买3号电池', '12月20日订单 催款', '3点注意事项',
  '早一点出门', '下午开会', '写工作日报', '交每日报表', '太好了!中午吃面', '跟进订单 #1023', '学 C#语言', '良率 99.5', '比例 24/70', '13月5日', '32号', '25:00 开会', '生日礼物'
].forEach(text => assert.deepEqual(check(text, {}), [], text));

// 点过「×」的按原样留在标题里，里面的字也不再认；别的照样认。
check('明天下午3点 交报告', { title:'明天 交报告', dueOn:'2026-12-23', dueTime:'15:00' }, { plain:['明天'] });
check('明天下午3点 交报告', { title:'下午3点 交报告', dueOn:'2026-12-24' }, { plain:['下午3点'] });
check('每周五 写周报', {}, { plain:['每周五'] });
check('明天 交报告 !高', {}, { plain:['明天', '!高'] });
// 日历的格子里：没写日期就是那一天，写了的算数。
check('交报告', { dueOn:'2026-12-30' }, { day:'2026-12-30' });
check('9点交报告', { title:'交报告', dueOn:'2026-12-23', dueTime:'09:00' }, { day:'2026-12-23' });
check('每天 交报告', { title:'交报告', dueOn:'2026-12-30', repeat:'daily' }, { day:'2026-12-30' });
check('明天交报告', { title:'交报告', dueOn:'2026-12-24' }, { day:'2026-12-30' });

// 抽屉里手打的时间。
const time = text => context.parseMyTaskTime(text);
assert.deepEqual(['', '14:30', '9:05', '930', '1430', '9', '14.30', '下午3点半', '3点', '晚8点'].map(time), ['', '14:30', '09:05', '09:30', '14:30', '09:00', '14:30', '15:30', '15:00', '20:00']);
assert.deepEqual(['25', '14:70', '下午', '3点开会', 'abc'].map(time), [null, null, null, null, null]);

console.log('my-task quick text: ok');
