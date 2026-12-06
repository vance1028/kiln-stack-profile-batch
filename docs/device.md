# 设备通讯与现场资料

各替身端口只监听本机。启动输出的 mode 分别采用 line（UTF-8 JSON 行）、binary（大端两字节长度和 UTF-8 JSON）和 udp（单报文 UTF-8 JSON）。TCP 连接的分块不等于消息边界，单条有效负载最长 16384 字节。UDP 首次接收设备推送之前发 op=listen。其他端可发 hello。每条请求带 id，设备回报 received 只确认接收，实际观测独立推送。history 可带 boot、after，读取设备当前代次保留的记录和最近收件确认，并报告是否有 gap。不同设备的启动周期与数据位置分别解释。

控制端用 JSON 行。advance 的 to 将模拟时钟前推并送出已有来件。inject 带 id（设备名）、kind 和 body，可发送新的原始观测。isolate、connect、restart、drop-reply 指定一个 id，分别用于模拟断接、重新接触、单设备启动以及丢失下条接收确认。requests 显示各设备真实收到的请求。台架不替运营人员决定物理结果。不同业务设备的 payload 见下列字段说明。

sample 给 probe、rack、depth、from、to、lo、hi；mount 给 rack、array、depths、since、observed；door 给 drawer、state、at；handoff 给 unit、range、who、stage、witness。depth 为物理层数，mount 到位后的 warmup 尚不能提供独立验收证据。 两排都已经各有一段上层独立通过，下面的有效驻留需另测。一个阵列不能在同一遮挡时段用于两排；换位的时点为下一项 warmup 起点。 depthLagMins 是探头离开相应局部空气后在合成试件深处所见的滞后范围，单位为分钟。暖机与滞后分别核对。
