# 教学阶段与版本

按 2026-12-03 本地源码整理。 [教学接口](../../backend/teaching/service.py) · [三类型状态](../../backend/teaching/typed_state.py) · [旧版推进](../../backend/teaching/progression.py)

外层 `phase` 控制课堂生命周期：`idle → video → discussion → done`。视频回看和课后对话是结束后的交互，不能把前端视图名称直接等同于后端 phase。

| 会话类型 | 教学推进 |
|---|---|
| 连续教学会话 | `dialogue_version=1`，导师围绕当前知识点和对话历史教学。程序保存达标证据、题卡与知识点切换，掌握后继续下一点。 |
| 早期三类型知识点会话 | `recall → reinforce（有待巩固点）→ wrapup`，首轮每点最多 5 轮，补强最多 8 轮。启用 `cards_version=1` |
| 保存的旧版会话 | 保留 `recall/reinforce/discuss/wrapup` 及该会话配置，历史默认 8/4 轮不能套用到 v4 |
| 动态教学会话 | 使用独立受限执行器与版本化策略；以可信配置和会话保存版本为准 |

三类型会话按原始要求累计学生证据。一条回复可能只证明知识点的部分要求，简单附和也不足以证明掌握。课堂反馈会记录仍需巩固的要求。

## 现行教学分支与提示词

| 环节 | 行为与源码 |
|---|---|
| 题卡 | 连续教学的记忆、概念、设计知识点均可使用题卡。新题卡为一道单选或判断题，程序校验题目格式、打乱选项并判分。提交后，导师可以引用独立答对的题目，确认作答完整证明的掌握要求。全部要求达标后切换知识点，仍有缺口时围绕缺口继续教学。历史多题卡仍可分次提交。早期三类型会话沿用记忆类题卡和原有评估规则。 [连续教学题卡工具](../../backend/teaching/continuous_dialogue.py) · [校验和判分](../../backend/teaching/question_cards.py) |
| 早期三类型的概念与设计策略 | 概念类根据实际回答和帮助记录选择提示或讲解。设计类围绕原始能力、约束和成功标准组织构造任务。讲解本身不计入学生证据。 [概念策略](../../backend/teaching/concept_guidance.py) · [三类型回复策略](../../backend/teaching/typed_teaching.py) |
| 连续对话与课后续学 | 模型结合当前消息、近期历史和知识点状态讲解，按需用 `record_evidence` 提交学生原话作为掌握证据。课后根据学生最近的发言、单题卡提交或旧多题卡的部分提交选择未掌握点。没有这些记录时按课程顺序开始。全课达标后可继续答疑。 [连续教学](../../backend/teaching/continuous_dialogue.py) |
| 早期三类型的对话评估和回复 | 使用 `submit_current_assessment` 评估学生原文，程序更新要求与教学计划，再生成面向学生的自然中文。首问跳过评估，题组卡使用独立出题、判分和答疑路径。 [评估与回复提示词、动态上下文](../../backend/teaching/typed_teaching.py) · [计划与推进](../../backend/teaching/typed_state.py) |
| 兼容流程 | 旧版课堂和课后使用各自的图与提示词。动态教学由显式配置选择，并保留自己的决策和回复协议。 [旧版提示词](../../backend/teaching/prompts.py) · [动态流程](../../backend/teaching/dynamic_teaching.py) |

三类型会话结束后可补完未掌握点。早期流程的 5/8 轮上限仅用于课堂。课后反馈可更新，课堂原始反馈保留。历史实施和失败样例见[教学文档](../knowledge-teaching/README.md)。
