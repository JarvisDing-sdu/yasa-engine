# C 和 C++ 测试

**看靶场，打开 [benchmarks](benchmarks/)。看 Engine 自身的回归测试，打开 [parser](parser/)、[analyzer](analyzer/) 或 [checker](checker/)。** 只有靶场的题目进入下面的评测表。

| 靶场 | 正例 T | 反例 F | 合计 | 已配对 | 未配对 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [C 语义](benchmarks/sast-c/catalog.json) | 115 | 115 | 230 题 | 115 组 | 0 题 |
| [C++ 语义](benchmarks/sast-cpp/catalog.json) | 24 | 24 | 48 题 | 24 组 | 0 题 |
| C API | 14 | 6 | 20 题 | 单独统计 | 20 题 |

表中是题目标注。**一组有两道题，已经包含在题数里。** 原有 144 道 C 语义题补入 86 道对照题，C++ 在原有 4 组基础上新增 20 组。两种语言的 278 道语义题共 139 组。20 道 API 题单独运行。

- C 的 11 类包括表达式与赋值、调用上下文、数组、结构体字段与联合体、复制与传参、指针与别名、分支与循环、跳转与短路、跨文件链接、宏和标准库数据传递。
- C++ 的 11 类包括引用、Lambda、模板、结构化绑定、名称与重载解析、构造与复制、成员指针、继承与虚函数、运算符与转换、范围循环、异常与对象生命周期。

## 目录怎么读

```text
test/c-family/
├── benchmarks/
│   ├── sast-c/          C 题库入口和分类配对表
│   ├── sast-cpp/        C++ 题库和分类配对表
│   ├── score.ts         校验分类、按题和按组计分
│   ├── report.ts        生成 Markdown 和 JSON 汇总
│   └── verify_labels.py 独立编译运行并核对标签
├── config/              测试函数规则和样例编译参数
├── fixtures/            Engine 单测用的小项目、代码片段
│   ├── clang/           编译器测试材料
│   ├── callgraph/       调用图样例
│   ├── checker/         检查器样例
│   ├── semantics/       C 语义回归的 85 道题
│   └── cpp/             C++ 和混合工程回归材料
├── parser/              解析、预处理和 UAST 转换测试
├── analyzer/            分析器、建图和命令行测试
├── checker/             检查器、规则和评分测试
├── prepare-benchmark.ts 读取题目和核对分类
├── run-benchmark.ts     统一运行靶场
└── report/              本地运行记录
```

C 源码由父仓库的 `workstreams/c-family/yasa-c-extension/benchmark/sast-c/case/` 管理。本地 `benchmarks/sast-c/case` 链接到这份源码，未建链接时脚本直接读取父仓库。C++ 小样例在 [benchmarks/sast-cpp/case](benchmarks/sast-cpp/case/)。

[Engine 语义回归](checker/test-c-semantics.ts)使用 [fixtures/semantics](fixtures/semantics/) 的 85 道题，其中 82 道与 C 靶场重叠。回归成绩单列。父仓库的 `value-flow` 和 `xast-values` 测试输入与返回值的依赖关系，也单独统计。

## 配对标准

- 文件或目录名末尾的 `_T` 表示应命中，`_F` 表示应不命中。多文件题按最外层带标签的目录计一次。题号使用相对路径，单文件去掉扩展名。
- 按待测语言特性分组。每个 `catalog.json` 的 `pairs` 记录一对题的编号、正例、反例和关键差异 `contrast`。例如 `struct-field` 把写入同一结构体、分别读取原字段和另一个独立字段的两题放在一组。
- 只有能解释同一语义差异的两道题才配对。两侧保持相同的编译参数，尽量只改变一个关键条件。例如 [C++ 引用绑定](benchmarks/sast-cpp/case/auto_ref/) 的两题只改动 `auto &` 与 `auto`，观察赋值是否写回原变量。
- 每道语义题在所属题库中只能出现一次。新增题按组加入，并同步更新分类表。遗漏、重复、正负反置或配对说明为空都会导致校验失败。[入口单测](checker/test-benchmark-entry.ts)还会核对配对双方的编译参数、C 文件注释和题号，并检查两套语义题库的 `unpaired` 都为空。

## 独立复核标签

在 Engine 目录运行下列命令。需要 Python 3.9 以上版本。默认使用 clang 和 clang++，也可以通过 CC 和 CXX 指定 GCC 工具链。只在已审阅过的本地样例上运行。

```bash
python3 test/c-family/benchmarks/verify_labels.py
CC=gcc CXX=g++ python3 test/c-family/benchmarks/verify_labels.py
```

[复核脚本](benchmarks/verify_labels.py)按分类表逐题编译和运行，只使用语义题。每题分别注入两种短字符串，观察输出中是否保留相应标记。带整数参数的入口依次传入 0、1、2、3，只要有一种取值能把标记传到终点，该次就记为命中。两种标记的结果必须一致，并与题目标签相符。API 题不执行。

这个检查独立于 YASA。有限输入能帮助发现误标，无法证明反例在所有输入下都成立。静态分析成绩仍以统一入口的报告为准。

## 运行与评分

在 **Engine 目录** 执行。需要 Node.js、Engine 依赖和可用的 Clang。

```bash
node --require tsx/cjs test/c-family/prepare-benchmark.ts --summary
npm run test-c-cpp
```

第一条只核对题数、分类和规则。第二条运行三个分组。也可以用 `npm run test-c-cpp -- <空目录>` 指定输出。独立检出 Engine 时，先用 `node --require tsx/cjs test/c-family/prepare-benchmark.ts <sast-c目录>` 链接完整 C 题库，该目录需包含 `case/`。

[运行脚本](run-benchmark.ts)统一使用 `--language c-cpp --astBackend clang` 和 [taint-flow-c-family-default](../../resource/checker/checker-pack-config.json) 中的 `taint_flow_c_cpp_input`。每题独立分析，多文件题共用一个分析域。C 使用 GNU11，C++ 使用 C++17。优先选用本地原生组件配套的 Clang，找不到时使用 PATH 中的 clang。[构建配置](config/benchmark-build.json)按目录或文件提供测试宏，每次只测选定的条件编译分支。

- C 和 C++ 语义题共享[一对测试函数](config/rule_config_xast_c.json)。起点为 `taint_src()` 的返回值，终点为 `taint_sink()` 的第一个参数。只计本题指定终点，重复报告计一次。
- C API 题来自 `real_api/` 和 `c_semantics/real/`，单独加载 [C Family 默认规则](../../resource/example-rule-config/rule_config_c_family.json)，沿用题内是否有报告的口径。
- 正例命中、反例未命中，整组才通过。任一题分析未完成，单列该题和该组。单题成绩仍保留另一题的有效结果。

打开 `report/c-cpp-<时间戳>/summary.md` 查看成绩和配对明细。根目录的 `summary.json` 汇总三个分组。各组目录中保留逐题 `summary.json`、编译清单 `compile_commands.json`、构建配置 `build-profile.json` 以及原始 `report/`。诊断在 `report/analysis-manifest.json`。

退出码 0 表示分析完成，答错的题在汇总中查看。退出码 2 表示存在能定位到具体题目的未完成项，其他题照常计分。退出码 1 表示运行失败或记录不一致，不能给出完整成绩。

`npm run test-c-family` 跑 Engine 的回归测试。`npm run test-c` 和 `npm run test-cpp` 保留为单测子集，均不计入靶场分数。
