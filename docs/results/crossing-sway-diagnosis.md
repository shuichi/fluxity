# 渋谷 Enhanced で横断途中の横移動を小さくする

Follow footsteps で青の横断帯を歩く人が、先行者の足跡をたどりつつ、列をまたぐような横移動を抑えられるようにした。身体半径が0.25 mなら、横速度の目安は0.25 m/s。速く横へ動いている最中は徐々に戻す。ORCAが見つけた速度を、この目安に合わせても対人・歩速・加速度の全制約を満たせるときだけ調整する。先行者がいる人と先頭が対象。車道に出る計画を持つ人は、帯内にいる間も本人の迂回方向を基準にする。予測余白は回避強度1で従来どおり9 cm。[実装](../../src/simulation/ReciprocalAvoidance.ts)・[モデル解説](../algorithms.html#reciprocal-avoidance)

## 変更前後の比較

シード42・137・911をそれぞれ同じ初期状態で比較した。北側は青固定24秒、渋谷は全赤15秒の後に自動信号へ切り替えて75秒。渋谷はMixed、Enhanced、回避強度1、希望歩速設定1.35 m/s。車両・迂回・密度誘導を有効にした。変更前は `afaef6e`、変更後のシミュレーションソースSHA-256の先頭は `cc8c6fc6843f`。次の表は3試行の合計。大回りは、割り当てた帯の中央12〜88%を進みながら、3秒で横に1〜2.2 m動き、続く3秒に逆向きに同じ範囲だけ動いて開始時の横位置から0.5 m以内に戻った人を数えた。分母は各試行で歩き方を6秒間観測できた人数。横断中の迂回を含む。

| 配置 | 大回りした人数／対象人数 | 塗装帯内で始まった接触 | 観測終了までに対岸に着いた当初の待機者 |
|---|---:|---:|---:|
| 北側30人対30人 | 5 / 178 → 0 / 180 | 0 → 0件 | 179 → 174人 |
| 渋谷1,000人 | 34 / 1,733 → 10 / 1,718 | 0 → 4件 | 1,238 → 1,240人 |
| 渋谷5,000人 | 49 / 3,079 → 23 / 3,135 | 9 → 14件 | 3,347 → 3,375人 |

片側への列移動も測った。同じ青の帯内で2秒間に0.5 m以上対岸へ進めた人のうち、その間に横位置が1 m以上変わった人を各試行で1度だけ数える。後で元の列に戻るかは問わない。北側は99 / 180人から21 / 180人、渋谷1,000人は1,342 / 2,145人（62.6%）から871 / 2,119人（41.1%）、5,000人は1,970 / 4,282人（46.0%）から1,428 / 4,316人（33.1%）に減った。ここには予定した迂回に伴う横移動も入る。[2秒の横移動と6秒の切り返しを測るスクリプト](../../scripts/measure-crossing-sways.ts)

渋谷5,000人で大回りした人は、通常経路で5人から0人、迂回中で44人から23人。塗装帯内で身体が重なった延べ時間は463.1組秒から456.8組秒になった。1,000人では0組秒から1.53組秒。追加後の渋谷の塗装帯内接触は、すべて少なくとも片方が迂回中だった。横断帯中央で対岸方向の速度が0.2 m/s未満だった時間割合は、3シードの単純平均で1,000人が4.85%から9.12%、5,000人が13.03%から13.15%。5,000人では短い切り返しの回数も773回から824回に増えた。切り返しは1秒以内に横速度が逆向きとなり、前後とも0.2 m/s以上ある場合を数えた。[接触・進捗の計測方法](../../scripts/measure-crossing-coordination.ts)

北側の47番は、元の方式で1.61 m横に出て1.81 m戻った。変更後は対向者をいったん待って通し、同じ6秒間の前進は6.96 mから2.52 mになった。西側の475番は、全員への変更後に一方向に2.51 m斜行して迂回に入った。一方向の移動と、列から出たり戻ったりする動きは区別して確認した。どちらもシード42で、俯瞰の黄線は同じ人物の歩いた軌跡。全員の歩き方が変わるため、観察区間で出会う人や位置は異なる。[北側の実時間映像](crossing-sway-north.mp4)・[西側の俯瞰と目線](crossing-sway-west.jpg)

## 西側の475番を同じ位置から比べる

1,000人、シード42。映像の上段は俯瞰、下段は高さ1.65 mから撮った同時刻の場面。黄線は身体の実軌跡、白破線は割当レーン。左は通常の足跡追従、右は青信号から15.33〜21.33秒の6秒間、475番だけが先行者の足跡選択を休む実験である。介入を始めるまで対象者と周囲の人物のスナップショットは一致した。双方の対人回避は作動し、周囲の人も通常どおり動く。

| 青信号から | 通常の横位置 | 475番が追従を休んだときの横位置 |
|---|---:|---:|
| 15.33秒 | −0.48 m | −0.48 m |
| 18.33秒 | −1.74 m | −0.82 m |
| 21.33秒 | −0.31 m | −0.77 m |

通常時は先行者が250番、940番、95番の順に変わった。割当レーンは両条件とも帯の中心から−0.76 mの位置で一定。追従を休んだ6秒は横移動が0.34 m、戻りが0.05 mだった。15 fpsで両端を含む91枚を調べたところ、475番の身体円が他の人と重なるフレームは両条件とも0枚で、最も近い身体間隔は8.9 cmと9.0 cmだった。これは通常経路の1人について原因を切り分けた比較である。

## 3方式、3配置、3シード

全方式で同方向への情報共有と足跡追従を使用した。表中の「変更前」は調査開始時の渋谷 Enhanced を指す。基準コミットは `afaef6e2427ed601cd773e5330c37dabe2572f43`。試作はそれぞれこの版から独立に分岐した。

| 方式 | 変更点 | シミュレーションコードのSHA-256先頭12桁 |
|---|---|---|
| 変更前 | 歩行に成功した先行者の足跡をたどる。 | `d40fc4d0d421` |
| 同じ列の足跡（C） | 先行者を選ぶとき、横へ許容する中心間隔を1.3 mから2人の身体半径の合計へ変更。後続の中心から先行者の足跡までの許容距離を0.65 mから後続自身の半径へ変更。 | `3a1da455721e` |
| 横修正を抑えるORCA（W） | 青信号で足跡追従方式の帯に触れて局所回避する際に、割当帯の横軸を渡す。ORCA制約の境界上で速度を選ぶとき、希望速度との差の二乗を前方向に1倍・横方向に7倍とした。横へ歩く希望が先に与えられた場合、その横速度を保つ方向にも働く。身体半径と安全余白は変更前と同じ値を使う。 | `e1422cbf9fbb` |

**表の分母**は青信号中に同じ割当帯の中央で6秒間連続して観測でき、前半・後半各3秒で横断方向へ0.8 m以上ずつ進んだ実人数。身体円全体が担当する帯の矩形内にあり、車道を占め、割当トラックの長手方向12〜88%にある時間を使う。出入口の通過中と退避中を除き、条件に入る迂回中の人を含む。割当帯を離れ、**隣の塗装帯に乗っている区間は、この表の分母・分子から外れる**。各方式で歩いた位置と速度に応じて分母も変わる。

**往復した人数**は、同じ6秒で横に1 m以上動き、逆向きに1 m以上戻って、開始時の横位置から0.5 m以内に収まった人数。表には往路・復路の両方が2.2 m以内の場合を示す。開始時刻を1/30秒ずつずらし、同一人物は何回往復しても1人と数えた。退出後に入った別人は新しい世代として数えた。

| 配置 | シード | 変更前 | 同じ列の足跡（C） | 横修正を抑えるORCA（W） |
|---|---:|---:|---:|---:|
| 北側30人対30人 | 42 | 5 / 60 | 2 / 60 | 0 / 60 |
| 〃 | 137 | 0 / 59 | 7 / 60 | 0 / 59 |
| 〃 | 911 | 0 / 59 | 0 / 59 | 0 / 60 |
| 渋谷1,000人 | 42 | 8 / 579 | 5 / 544 | 5 / 548 |
| 〃 | 137 | 7 / 566 | 12 / 552 | 5 / 550 |
| 〃 | 911 | 19 / 588 | 9 / 562 | 13 / 586 |
| 渋谷5,000人 | 42 | 19 / 1,065 | 24 / 1,052 | 22 / 1,079 |
| 〃 | 137 | 16 / 997 | 24 / 997 | 16 / 954 |
| 〃 | 911 | 14 / 1,017 | 15 / 1,029 | 22 / 1,028 |

3シード合計で、1,000人は変更前1.96%、C 1.57%、W 1.37%。5,000人は変更前1.59%、C 2.05%、W 1.96%だった。5,000人では迂回区間で往復した人がそれぞれ44人、59人、56人。帯別の人数は西・南・東・北・斜めの順に、変更前が4・16・8・3・18人、Cが15・20・12・3・13人、Wが18・23・7・3・9人だった。

| 3シード合計 | 変更前 | 同じ列の足跡（C） | 横修正を抑えるORCA（W） |
|---|---:|---:|---:|
| 北側で距離の上限を外した往復 | 5 / 178 | 9 / 179 | 0 / 179 |
| 1,000人で距離の上限を外した往復 | 34 / 1,733 | 27 / 1,658 | 23 / 1,684 |
| 5,000人で距離の上限を外した往復 | 50 / 3,079 | 64 / 3,078 | 60 / 3,061 |
| うち5,000人で片道でも2.2 mを超えた人 | 1 | 2 | 0 |

1秒おきの開始時刻だけを使うと、5,000人の往復は変更前31人、C30人、W28人だった。同じ格子を0.5秒ずらすと28人、35人、30人に変わった。表は全開始時刻を使っている。6秒よりゆっくりした弧や片側へ移ったままの列変更は別の動きである。北側の47番はCで5.93〜11.93秒に片側へ2.15 m移動し、この時間窓の往復条件には入らない。停止率や接触の集計には既存の[横断時の比較計測](../../scripts/measure-crossing-coordination.ts)を使う。

## 実際に身体が入っている帯での補助計測

5,000人・シード42で、割当の有無にかかわらず地図上で身体全体が入っている各横断帯を追った。その帯全長の中央12〜88%に6秒間連続しており、帯の軸に沿って両方の3秒で同じ向きに0.8 m以上進んだ人を数える。帯が交差する地点では両方の軸を独立に調べ、全体の人数は重複を除いた。

| 距離の上限なしの往復 | 変更前 | 同じ列の足跡（C） | 横修正を抑えるORCA（W） | 身体半径に応じた横速度制限 |
|---|---:|---:|---:|---:|
| いずれかの実帯にいる窓 | 52 / 1,417 | 51 / 1,375 | 37 / 1,380 | 26 / 1,381 |
| 実帯と割当が1フレーム以上異なる窓（割当なしを含む） | 2 / 175 | 11 / 151 | 4 / 137 | 8 / 134 |
| 全体のうち片道でも2.2 mを超えた人 | 1 | 3 | 1 | 0 |

身体半径に応じて横速度を抑えた方式（コードSHA-256先頭12桁 `cc8c6fc6843f`）では、同じ初期配置で実帯全体の往復率が1.88%になった。実帯と割当が異なる区間を含む窓では、変更前の1.14%から5.97%へ増えた。迂回経路を使う区間を含む窓では、49 / 1,320人から26 / 1,291人になった。

実際の帯での往復率は変更前3.67%、C 3.71%、W 2.68%。このシードのWでは、割当帯で測ると1.78%から2.04%に増え、実際の帯で測ると減った。中央を定める基準と進行方向も各集計で異なる。隣帯を歩いた影響は2行目で確認できる。

## 再現条件

北側は青固定24秒、6人幅・5段の隊列が両側から進む。車両、店舗と帯外迂回を外した配置。実配置は各シードで全赤・Individualを15秒進めてから、信号を自動・歩行方式を足跡追従に切り替え75秒観測した。同一配置・同一シードの3方式で切り替え時の人物・車両スナップショットのハッシュが一致した。[北側の配置](../../scripts/crossing-coordination-scene.ts)・[測定スクリプト](../../scripts/measure-crossing-sways.ts)

```sh
node --import tsx scripts/measure-crossing-sways.ts --scene=opposing --seed=42
node --import tsx scripts/measure-crossing-sways.ts --scene=shibuya --count=1000 --seed=42
node --import tsx scripts/measure-crossing-sways.ts --scene=shibuya --count=5000 --seed=42 --marking=occupied
```

人数とシードを表の値に替えて実行すると、分子・分母、幅の上限を外した人数、帯別・迂回中の人数、開始時刻をずらした人数、コードと初期配置のハッシュがJSONで得られる。シミュレーションコードのハッシュは `src/simulation/` 直下のTypeScriptファイル名と内容を名前順に連結して計算した。

<details>
<summary>計測に使った試作を再現する差分</summary>

基準コミットの新しいチェックアウトごとに測定スクリプトを置き、比較する試作の差分を保存して `git apply` で適用する。2つの差分は個別に適用した。計測は上記の `node --import tsx` を使用した。

**C**

```diff
--- a/src/simulation/CrossingTrails.ts
+++ b/src/simulation/CrossingTrails.ts
@@ -104,7 +104,8 @@
     const mark = this.marking[id], axis = this.axes[Math.abs(mark) - 1];
     const ahead = dx * dir.x + dz * dir.z;
+    const bodyWidth = this.agents.radius[id] + this.agents.radius[j];
     // A strict ordering along the physical crossing also rules out cycles of followers.
     if (Math.sign(mark) * (dx * axis.x + dz * axis.z) <= 0.2
-      || this.dirX[j] * dir.x + this.dirZ[j] * dir.z < 0.75 || ahead < 0.25 || ahead > RANGE || Math.abs(dx * dir.z - dz * dir.x) > 1.3
+      || this.dirX[j] * dir.x + this.dirZ[j] * dir.z < 0.75 || ahead < 0.25 || ahead > RANGE || Math.abs(dx * dir.z - dz * dir.x) > bodyWidth
       || this.marking[id] !== this.marking[j] || this.count[j] < 2) return Infinity;
     const base = j * SAMPLES, first = (this.slot + SAMPLES + 1 - this.count[j]) % SAMPLES;
@@ -121,5 +122,5 @@
       }
     }
-    if (nearest > 0.65 ** 2) return Infinity;
+    if (nearest > this.agents.radius[id] ** 2) return Infinity;
     const gap = this.agents.radius[id] + this.agents.radius[j] + 0.14;
     const latest = base + this.slot;
```

**W**

```diff
--- a/src/simulation/ReciprocalAvoidance.ts
+++ b/src/simulation/ReciprocalAvoidance.ts
@@ -40,4 +40,5 @@
 export class ReciprocalAvoidance {
   private count = 0;
+  private lateralX=0;private lateralZ=0;
   private readonly ids = new Int32Array(MAX_PLANES);
   private readonly ranks = new Float64Array(MAX_PLANES);
@@ -119,5 +120,7 @@
       }
       if (lower > upper + EPS) return false;
-      const t = Math.max(lower, Math.min(upper, -nz * this.preferred.x + nx * this.preferred.z));
+      const parallel=-nz*this.lateralX+nx*this.lateralZ;
+      const crossGoal=(this.preferred.x-offset*nx)*this.lateralX+(this.preferred.z-offset*nz)*this.lateralZ;
+      const t=Math.max(lower,Math.min(upper,(-nz*this.preferred.x+nx*this.preferred.z+6*parallel*crossGoal)/(1+6*parallel*parallel)));
       out.x = offset * nx - t * nz; out.z = offset * nz + t * nx;
     }
@@ -126,5 +129,6 @@

   solve(id: number, agents: AgentData, desiredX: number, desiredZ: number, speedLimit: number, dt: number,
-    horizon: number, padding: number, stationary: Uint8Array | undefined, passSide: number, out: Velocity): void {
+    horizon: number, padding: number, stationary: Uint8Array | undefined, passSide: number, out: Velocity, axis?: {ux:number;uz:number}): void {
+    this.lateralX=axis?.uz??0; this.lateralZ=-(axis?.ux??0);
     const vx = agents.current.vx[id], vz = agents.current.vz[id], delta = PEDESTRIAN_ACCELERATION * dt;
     const speed = Math.max(speedLimit, Math.hypot(vx, vz) - delta);
--- a/src/simulation/Simulation.ts
+++ b/src/simulation/Simulation.ts
@@ -621,4 +621,5 @@
       const roadAccess = clearance ? !!clearance.roadAccess[i] : !!followingTrack && this.crosswalkFlow!.usesDetourSurface(i);
       this.encounterContext.reciprocal = !!reciprocal;
+      this.encounterContext.narrowAxis = guardedCrossing && reciprocal && !clearRoad && guardedCrossing.touchesRoadMarking(read.x[i], read.z[i], radius) ? this.crosswalkFlow.crossings[Math.abs(this.crosswalkFlow.active[i])-1] : undefined;
       this.encounterContext.followingTrail = trailLimit !== undefined;
       this.encounterContext.roadAccess = roadAccess;
--- a/src/simulation/Steering.ts
+++ b/src/simulation/Steering.ts
@@ -367,5 +367,5 @@
     if (reciprocal) {
       this.reciprocal.solve(id, agents, result.x, result.z, context.speedLimit ?? limit, context.dt ?? FIXED_DT,
-        horizon, padding, context.stationary, encounters?.passSide[id] ?? 1, result);
+        horizon, padding, context.stationary, encounters?.passSide[id] ?? 1, result, context.narrowAxis);
       this.resolvedNextVelocity = true;
     }
```

</details>
