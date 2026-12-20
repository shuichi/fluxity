# Fluxity — People in motion

ネイティブ **WebGPU / WGSL** と TypeScript で作った、リアルタイム3D群集シミュレーション。ゲームエンジン、3Dエンジン、WebGL、リモートの人物アセットは使用しません。

![Fluxity Shibuya Scramble](docs/screenshots/plateau-photo.jpg)

## 起動

Node.js **22.12以上**（または新しいLTS）を使用してください。

```sh
npm install
npm run dev
```

表示された `http://127.0.0.1:5173` を開きます。初期状態は **Shibuya Scramble / 1,000人 / seed 42 / 自動信号** です。

```sh
npm run typecheck  # strict TypeScript
npm test           # 数値・経路・メモリ境界のテスト
npm run build      # 型チェック + dist/ への本番ビルド
npm run preview    # ビルド結果をローカルで確認
npm run benchmark  # 広場のCPUシミュレーション性能測定
npm run benchmark:shibuya  # PLATEAU渋谷、青固定、1,000 / 5,000人
```

3D描画にはWebGPU対応のGPUとブラウザが必要です。Windows/macOSではハードウェアアクセラレーションを有効にしたChromeまたはEdge、MacではSafari 26以降が利用できます。`localhost` / `127.0.0.1` またはHTTPSで開いてください。[SafariのWebGPU対応について](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/#webgpu)

## デスクトップへのインストールとオフライン利用

オンラインで本番版のトップページを開き、使っているブラウザからFluxityを追加します。ローカルで試す場合は `npm run build` の後に `npm run preview` を実行し、表示されたURLを開いてください。

- **MacのSafari**（macOS Sonoma 14以降）では「ファイル」→「Dockに追加」を選びます。SafariとWebアプリは保存領域が別なので、追加したらオンラインのままDockからFluxityを一度開いてください。[Appleの手順](https://support.apple.com/ja-jp/104996)
- **Chrome**では、右上の「︙」→「キャスト、保存、共有」→「ページをアプリとしてインストール」を選びます。[Googleの手順](https://support.google.com/chrome/answer/9658361?hl=ja)

アプリの画面右上に **Ready for offline use** と表示されたら準備完了です。次回からはネット接続がなくても起動でき、全5シナリオ、渋谷の写真表示、アルゴリズム解説、比較動画、手元の動画ファイルの解析を利用できます。配信の再生にはネット接続が必要です。初回に保存する静的ファイルは検出モデルと推論用WASMを含め約194 MBです。**Offline setup incomplete** と表示された場合は、接続と端末の空き容量を確認して再読み込みしてください。

オンラインでアプリを開いたときや、画面に戻ったときに新版を確認します。保存が終わると右上に **Update available** が表示されます。現在のシミュレーションを終了してよいタイミングで **Update & reload** を押してください。ほかにFluxityや解説ページを開いている場合は、それらを閉じてからもう一度押します。更新ボタンがない旧版では、オンラインで開いてからFluxityのタブ・解説ページ・アプリをすべて終了し、開き直してください。

## GitHub Pagesへの公開

このアプリは静的ファイルだけで動作し、バックエンドは不要です。`shuichi/fluxity` の標準の公開先は **https://shuichi.github.io/fluxity/** です。

1. リポジトリの [Settings → Pages](https://github.com/shuichi/fluxity/settings/pages) を開き、**Build and deployment → Source** を **GitHub Actions** にします。
2. [公開用ワークフロー](.github/workflows/deploy-pages.yml) を含む変更を `main` にコミット・pushします。

   ```sh
   git add .github/workflows/deploy-pages.yml README.md
   git commit -m "Add GitHub Pages deployment"
   git push origin main
   ```

3. [Actions](https://github.com/shuichi/fluxity/actions) の **Deploy to GitHub Pages** が成功したら、公開URLを開きます。ワークフローを先にpushした場合は、Pages設定後に **Run workflow** から `main` を選んで実行できます。

以後は `main` へのpushで自動更新します。Node.js 24で `npm ci` → `npm test` → `npm run build` を実行し、成功したときだけ `dist/` を公開します。`dist/` のコミットや、個人アクセストークン・追加Secretsの登録は不要です。

Viteの `base: './'` により、JavaScript・CSS・favicon・Workerを `/fluxity/` 配下から読み込めます。WebGPUにはHTTPSと対応ブラウザ・GPUが必要です。公開URLは `https://` で開いてください。SharedArrayBufferを使わないため、追加のCOOP / COEPヘッダー設定は不要です。

公開処理が失敗した場合はActionsの失敗したステップを確認してください。`Configure Pages` で失敗する場合はSourceが **GitHub Actions** になっているか、`Deploy to GitHub Pages` で権限エラーになる場合は `github-pages` 環境の保護ルールで `main` が許可されているかを確認します。

参考：[GitHub公式のカスタムワークフロー手順](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)、[Viteの相対base設定](https://vite.dev/guide/build#relative-base)。

## 操作

- 左ドラッグ：カメラ回転。右ドラッグ：平行移動。ホイール：ズーム。
- 人物をクリックまたはタップすると主観視点に入ります。カメラは身体が向きを変えるとゆっくり旋回し、**赤い輪**がその人の見ている水平方向を示します。分岐でもう一方の道に目をやったり、信号待ちで横を見たりすると、輪がそちらへ動きます。視線が画面外や左の操作パネルに隠れると、輪に矢印が付きます。`Esc`キーか画面右上の戻る矢印で元の視点に戻れます。
- カメラツールバーで Perspective / Overview / Street と、渋谷限定の [Live cam](#live-cam) を選べます。`R`で視点をリセットします。
- Pause / Resume、または `Space`：一時停止・再開。
- Reset：同じ設定・同じシードで再初期化。
- **Population** でシナリオ全体の歩行者数を1k・2k・3k・4k・5kから選べます（1kは1,000人）。渋谷では歩道で信号を待つ人も含みます。
- シナリオ：Shibuya Scramble、City Plaza、Bidirectional Corridor、Bottleneck、Crossing Flow。
- **Environment** 欄の **Rain** は全シナリオで使えます（初期値オフ）。オンにすると街が少し暗くなり、雨が降り、歩行者が傘をさします。人の配置や時刻を保ったまま切り替えられます。一時停止中は見た目が変わり、再生すると傘の幅に合わせて間隔を取ります。**Personal space** が0倍のときは対人回避が働きません。[雨の日の間隔と混雑時の挙動](docs/algorithms.html#rain)
- 渋谷の **Crossing scene** で Ordinary（通常）、Runner（走者）、Selfie（自撮り）、Group（同行者）、Mixed（混合）を選べます。標準は Mixed / Enhanced です。**Walking model** を切り替えると同じ初期配置と出演者で再開します。Enhanced では **Density-guided entry** が初期設定でオンになり、密度と対向流に応じて横断歩道に入る位置を選びます。オフにして同じシードで歩き方を比べられます。
- 渋谷の Enhanced で **Crossing paths** を切り替えると、同じシードで横断中の通り方を比較できます。**Individual** は従来の個人回避、**Look ahead** は数歩先で対向者を避ける進路選択、**Shared paths** はそこに前を歩く同方向者との整列を加える方式です。初期値の **Follow footsteps** では、同じ横断帯で前の人が実際に歩いた場所を後続が順にたどります。迂回中にも帯内で進む向きが合えば追従します。足跡をたどるためにどれだけ向きを変えるかは人によって異なります。[横断中の進路選択](docs/algorithms.html#crossing-coordination)
- **Track participant** を押すと、選んだ場面の走者・撮影者・同行者を近くから追えます。もう一度押すと追跡を終了します。[比較映像と計測結果](docs/results/shibuya-crossing-behavior.md)
- ShibuyaのBuilding appearance：**Photo / Solid**。PLATEAUの写真表示と単色表示を、歩行者の状態を維持したまま切り替えます。
- 渋谷の **Traffic signals** では、**Auto**（自動切替）、**Walk**（歩行者）、**E–W**（東西の車）、**N–S**（南北の車）、**All red**（全赤）を選べます。手動で通す方向を変えると、青点滅または黄と所定の全赤を経て、選んだ方向の青を維持します。**All red** は次の操作まで全赤を維持します。街頭の灯器と操作パネルには、実際にその時点で有効な信号が表示されます。一時停止中も指定でき、再生すると切り替えに必要な時間が進みます。
- 渋谷の横断歩道では、縁石に着く前から左右に分かれます。同じ方向の人は横断歩道の幅を使って並んで歩き、向かいから人が来ると、それぞれの進行方向の右側を多く使います。通常の回避には横断歩道の縁から最大0.8 mの範囲を使えます。Enhanced では、混み合っていても身体が通れる隙間であれば、相手側の肩を引いて歩幅と腕振りを小さくし、近くをすれ違います。
- 渋谷では斜め横断の両端に最初から人が集まります。Enhanced では、青になると横断口の端から白線の外へ直接踏み出す人もいます。混み具合や対岸から目的地への近さ、車道を避けたい度合いによって経路が変わります。青の間に混雑した横断口から隣の帯へ入った人は、交差点内の車道を回って自分のレーンの前方へ合流できます。横断中や対岸の列が混んでいる場合にも、車と周囲の人を避けて空いた車道を大きく回れます。交差点内の車道を使う歩き方を **Detouring** と呼びます。点滅や赤になってから車や人の列に足止めされた人も、同じ歩道へ早く上がれる場合は車道を回り込みます。渡り終えた人は横断口を空け、元の目的地へ進みます。**Waypoints** をオンにすると、その人が選んだ経由点を観察できます。[横断中の経路選択](docs/algorithms.html#crossing-detours)
- 渋谷では、赤信号の列が混み合うと、待っている人も同じ歩道の空いた場所に数歩移ります。青になると予定の横断口へ向かいます。移動中も待機人数に含まれます。[信号待ちの列](docs/algorithms.html#signal-queue)
- Enhancedでは、横断中に近づき合う対向者が2.25秒先までを見て進路を調整します。赤では、出発側に近い人が前の空きへ詰めたり、到着側を空けたりします。雨天は傘の幅も考慮します。[すれ違いの検証](docs/results/shibuya-passing-update.md)・[信号待ちの検証](docs/results/shibuya-waiting-update.md)
- 信号表示では、歩行者・東西の車・南北の車の灯色、次の切り替えまでのシミュレーション秒数、歩行者の待機人数と横断人数を確認できます。
- Simulation speed、Walking speed、Avoidance：実行中に調整可能。
- Seed：再現可能な初期配置・外観・目的地選択。
- Quality：解像度とLODのプリセット。Debug：描画診断。
- **Rendering → Algorithm overlays** の **Influence map** をオンにすると、渋谷シナリオ全域の混雑を観察できます。1.6 m四方のセルの色が歩行者密度（黄から赤、2人/m²以上で赤）、矢印が流れの向きを示します。**Waypoints** ではハチ公前広場の経由点と接続を水色で、車道を迂回する経路を橙色の2点と矢印で示します。歩道への退避中は、次の曲がり角か縁石までの区間を表示し、歩道に着くと消えます。**Uniform grid** は全シナリオで近傍探索に使う一辺2.4 mの格子です。各表示は初期値オフで、一時停止中も個別に切り替えられます。
- 詳細統計：可視人数、LODごとの人数、Draw Call、三角形数、CPU描画準備時間、描画解像度。
- **Benchmark** は5段階の人数を少ない順に、それぞれ**2秒ウォームアップして4秒間計測**します。FPS、Frame time、Simulation step、Draw Callを比較し、終了後は元の人数と再生状態に戻ります。計測中は同じカメラ・シナリオ・品質で比較してください。タブを非表示にすると計測を中止します。

ブラウザが非表示の間はWorkerも停止します。復帰時に経過時間分の計算を積み上げません。

<a id="live-cam"></a>
## 実写と方向別の通過人数を比べる

1. 渋谷で右上の **Live cam** を選び、**Open FNN tab** から[ライブカメラ](https://www.youtube.com/watch?v=dfVK7ld38Ys)の専用タブを開いて再生します。広告などが終わり、交差点が映ってからFluxityに戻ります。
2. **Track tab** を押し、ブラウザの共有画面で **FNN Shibuya · Fluxity camera** のタブだけを選びます。HTTPSまたはlocalhostでタブ共有に対応したデスクトップブラウザを使ってください。手元に同じ画角の映像があれば **Video file** で0.5倍速で解析できます。**Show video** は目視比較用です。
3. 信号の白い円と横断歩道中央の線が実写に合っていることを確認し、Fluxityを表示したままにします。色の点は追跡を確認した人の足元です。東側で傘や標識に隠れた人は、通過を確認した時点で点が現れることがあります。歩行者信号が赤から青に変わるのを2回確認すると、間の1周期の方向別通過人数が **Observed** に入ります。開始時にすでに青なら次の青まで待ちます。上段は矢印の方向、下段は逆方向です。
4. 信号が **Auto** で **Auto fit after each cycle** がオン（既定）のときは、同じシードで最初の1周期を最大4回試します。計測信頼度で重み付けした平均絶対誤差が改善したときだけ、採用した倍率で再開します。**Cancel fit** で試行を中止し、**Stop tracking** で共有と解析を止めます。固定視点を離れても停止します。

**Observed** は密集時の見落としを補った推定人数です。その下に追跡した人数と方向別の信頼度を示します。信頼度は追跡の連続性、密集、観測頻度などから計算した目安です。30%未満の方向は倍率を固定して調整から外し、残りは信頼度に応じて倍率の変更幅を決めます。手入力した行は重み1です。[昼の実写との比較](docs/results/shibuya-fnn-noon-counts.md)

自動集計は映像からの推定です。西側は画角外なので自動観測は最大8方向です。長い信号の欠測や映像の中断がある周期、縞模様を十分確認できない帯、通過が2人未満の方向は自動調整から外します。密集や傘で人が重なると数え違いが生じます。初めは自動調整をオフにし、目視と照合してから **Fit now** で手直しした値を使うこともできます。未観測は空欄、誰も通らなかったことを確認した方向は `0` とします。Fluxityは共有映像・音声・軌跡を保存せず、検出と試行をブラウザ内で実行します。

[9時台の検証](docs/results/shibuya-fnn-counts.md)を踏まえ、東側で一部が隠れた人の検出と、斜め横断での重複の除外を改善しました。[10時台の実写3周期の方向別比較](docs/results/shibuya-fnn-10h-counts.md)では、ハチ公側から北東へ向かう人の見落としと、斜め横断での方向の取り違えが残りました。解析できるコマ数が少ないときや密集時には、調整前に特にこの2本を目視で照合してください。

**Current cycle** はシミュレーションの進行中の累計、**Last full cycle** は直前の完了分です。**Δ** は計算人数から観測人数を引いた値、**Mean |Δ|** は観測方向だけの平均絶対誤差です。**Save CSV** で追跡人数、推定人数、信頼度、調整時の重み、適用済み倍率、映像の集計区間を保存できます。**Weight**（既定1倍、0〜5倍）は手動でも変更できます。**Apply & restart** で同じシードから再計測し、**Set all to 1×** の後に適用すると標準の需要に戻ります。ページを再読み込みすると入力は消えます。

調整が終わると **Fit result** に採用した試行の1周期分が表示されます。倍率で変わるのは行き先の選ばれやすさです。総人数は一定で、ある方向の倍率を変えると別の方向にも影響します。比較時は同じ周期番号、人数、信号条件を使ってください。[方向と集計方法](docs/algorithms.html#live-camera-flow)・[追跡と自動調整](docs/algorithms.html#video-tracking)

## 実写と歩き方・待ち位置を比べる

1. 渋谷の信号を **Auto** にします。上の手順でタブか動画の追跡を始め、青から次の青まで1周期を観測します。倍率を固定して再現する場合は **Auto fit after each cycle** を外します。
2. **Live cam → Paths, passing & waiting** を開き、南・東・北・斜めから横断歩道を選びます。**Replay simulation** は現在の設定とシードで最初の140秒を別に計算します。表示中の街はそのまま動きます。設定を変えたら再計算してください。
3. **Video** と **Sim** の列で中央6 mの軌跡、前進・横方向の速度、対向者の最接近距離を確認します。緑と橙が往復の向きです。速度と距離は中央値で、**Δ** は Sim から Video を引いた値です。 **Pass lateral** はすれ違う直前・直後の横速度です。**Usable pairs** で両者の足元を追えた組数も確認してください。
4. **Waiting positions** は道路を向いたときの左右4列、縁石から奥へ2 mずつ3行です。最後に観測した赤から15秒間さかのぼり、停止した延べ標本の割合を示します。**Distribution gap** は0なら一致、1なら重なる区画がありません。 **Mean depth** は縁石からの平均奥行き、**Depth gap** は奥行き分布のずれで、どちらも単位はmです。**Clear** では足元が隠れた可能性のある点を除いて比べます。

映像の足元から推定するため、傘や遮蔽で短い断片や過小な距離が混じります。同じ人の軌跡が複数に分かれることがあります。停止点が見えない岸の分布差は欠測です。映像と軌跡は保存しません。[計測方法](docs/algorithms.html#street-survey)・[雨天3周期と変更前後の比較](docs/results/shibuya-street-survey.md)・[別の時間帯ですれ違いと待機列の奥行きを検証](docs/results/shibuya-passing-depth.md)

## 渋谷駅前の信号

歩行者用は上が赤の停止人形、下が青の歩行人形です。5本の横断歩道が一斉に青になり、斜め方向も渡れます。交差点内に車が残っていれば、その車がこれから通る横断歩道では縁石で通過を待ちます。青点滅からは縁石で待ち、すでに縁石間の距離を2割以上進んだ人は、対岸まで走ります。2割未満の人は近い歩道へ引き返せます。車両用の横三灯は運転者から見て左から青・黄・赤です。車は青でも、出口の先に自車が収まる空きができるまで停止線で待ちます。黄に変わると、停止線までの距離が制動距離より短く、かつ出口が空いている車だけが進入します。[道路交通法施行令第2・3条](https://laws.e-gov.go.jp/law/335CO0000000270) · [警察庁「歩車分離式信号に関する指針」](https://www.npa.go.jp/laws/notification/koutuu/kisei/kisei20250131.pdf) · [東京観光公式サイトの渋谷駅前の写真・解説](https://www.gotokyo.org/jp/story/walks-and-tours/shibuya/index.html)

自動切替の基準は、2020年8月25日18時ごろに渋谷駅前で観測された140秒周期です。各行に示す方向が青の間、ほかの方向は赤です。自動信号では、交差点に人や車が残っていても、全赤が終わると定刻に次の方向が青になります。歩行者青で始めた場合、開始51秒で東西の車、101秒で南北の車、140秒で再び歩行者が青になります。[渋谷駅前の現地観測記録](https://www.shingou-saikuru.com/2019/01/shibuya-sta.html) · [渋谷駅前の信号制御を扱った研究](https://www.jstage.jst.go.jp/article/pjsai/JSAI2022/0/JSAI2022_3N3GS1003/_pdf/-char/ja)

| 通行順 | 青 | 切り替え時の灯色 | 全赤 |
| --- | --- | --- | --- |
| 歩行者 | 37秒 | 青点滅10秒 | 4秒 |
| 東西の車 | 44秒 | 黄3秒 | 3秒 |
| 南北の車 | 33秒 | 黄3秒 | 3秒 |

## 実装

- **Simulation**：DOM/WebGPUから独立したCPUのSoA状態。固定30 Hz、読み取り状態と次状態を分離。シード付き乱数。
- **Navigation**：障害物を含む歩行可能グリッドと目的地共有Flow Field。
- **ハチ公口の歩道と駅広場**　同じ目的地へ向かう複数の経路で、道幅と前方の混雑・対向流を比較します。横断口が混むと後続は広場側でも信号を待ち、青で元の横断歩道へ進みます。標準の渋谷シーンで有効です。[ハチ公口の人流比較](docs/results/shibuya-forecourt.md)
- **歩行者の出入り**　渋谷では沿道50か所の戸口と10か所の街路端を使い、通り抜け・店への訪問・店から街路へ向かう旅程を選びます。広場では建物と外周、通路・ボトルネック・交差流では通路の端を歩いて出入りします。1人が退出すると、同じステップで別の出入口から1人が登場します。設定人数は一定で、画面内の人数は視点と人の流れに応じて変わります。追従中の人が退出すると元の視点に戻ります。[渋谷の地点別の比較結果](docs/results/shibuya-destinations.md)
- **戸口での合流**　渋谷の建物では、戸口の幅に応じて入店と出店に使うレーンを配置します。入る人は手前の空いた列を使えます。新しい歩行者の出場口は、歩道へ合流しやすい場所を優先します。通行人は空いた戸口の前をそのまま通過します。歩道へ出てくる人がいて進路が重なる場合に、その人に道を譲ります。[渋谷全域での滞留と通過人数の比較](docs/results/shibuya-sidewalk-flow.md)
- **歩道の滞留からの退避**　渋谷では、同じ人たちが歩道で30秒以上ほとんど動けずにいると、メタAIが各人に歩道上の一時退避先を割り当てます。歩いて集団を離れた後は元の目的地に向かいます。[5,000人での北部歩道の検証](docs/results/north-sidewalk-recovery.md)
- **出入口での譲り合い**　渋谷の戸口や街路端では、歩行者が前方に見える相手の動きから進路が重なるかを判断します。通り始めた人を先に通すため、歩道上の人が脇へ一歩よけたり、短く立ち止まったりします。
- **店舗前の待ち方**　入店する人は、歩道で前の人が止まると一歩分を空けて待ちます。戸口へ斜めに並ぶときは、店から出る人が歩道へ出られるように進路を空けます。
- **Scramble crossing**：PLATEAU渋谷区2025年度版から切り出した約500m四方・440棟のLOD2建物と道路・歩道。歩行範囲は250m四方、5本の横断歩道・広場の補正は国土地理院の航空写真を参考に設定しています。描画と経路探索は同じ地図を共有し、信号はWorkerのシミュレーション時計で制御します。
- **渋谷の自動車**　東西・南北の車道に沿って左側を直進し、空いている区間では車ごとに20〜30 km/hの巡航速度を目指します。車は前方の車との間隔を保ち、停止線へ向けて減速し、前が空くと順に加速します。横断を始める前の歩行者は縁石で車を待ち、車は青でも進路上の歩行者に譲ります。交差する方向から先に入った車がいれば、新しく青になった方向の車はその後端が通過するまで停止線で待ちます。
- **Avoidance**：Uniform Gridによる近傍探索、目的地誘導、予測回避、速度調整、加速度・旋回速度制限、壁の押し戻し。
- **歩行者のしぐさ**　信号を待つ人は、ときどき信号や横を通る人に顔を向けます。目的地までの距離が近い二つの道があると、一部の人が少し足をゆるめて別の道を見ます。対向者には左右の空きと減速を比べて対応し、実際に身体が触れたときは接近速度に応じて上体を引きます。Streetでは足と顔を一緒に観察でき、人物をクリックするとその人が見た方向を追えます。
- **Worker**：上限付きの固定ステップ更新。Transferable ArrayBufferのプールを使用し、世代番号でリセット前の結果を除外。SharedArrayBuffer / COOP / COEPは不要。
- **Rendering**：WebGPUを直接使用。前後2スナップショットの位置・向き・歩行位相を補間し、requestAnimationFrameで表示。
- **People**：共有プロシージャルメッシュ。頭・髪・胴・腕・脚・靴を生成。体格・肌・服を個体ごとに変化。WGSLの頂点シェーダでIdle / Walk / Runの関節運動を計算。
- **Batching**：画面投影サイズによる3段階LOD、ヒステリシス、Frustum Culling、LODごとのInstance Compaction。人数に比例するDraw Callは発行しません。
- **Environment**：渋谷は事前変換した静的メッシュを同梱。その他のシナリオはプロシージャル生成。Directional / Ambient Lighting、距離フォグ、Instanced Quadの接地影。
- **UI**：HTML/CSS/TypeScriptのみ。実測の統計と非対応時のエラー表示。

詳細は [docs/architecture.md](docs/architecture.md) を参照してください。群集の経路探索・局所回避・信号制御の数式と原典は [アルゴリズム解説](docs/algorithms.html) にまとめています。このHTMLは本番ビルドにも含まれ、GitHub Pagesでは `/fluxity/docs/algorithms.html` で公開できます。

## 実寸の基準

渋谷の車・人・建物は、東西・南北・高さのすべてで **1ワールド単位＝1 m** として、同じカメラで描画します。

| 対象 | モデルの寸法と根拠 |
| --- | --- |
| 自動車 | カローラ スポーツ G（2WD）を基準に、全長4.375 m、車体幅1.790 m、全高1.460 m、ホイールベース2.640 m。走行中の接触判定には左右のミラーを含む全幅2.080 mを使います。[トヨタ主要諸元表](https://toyota.jp/pages/contents/corollasport/001_p_001/pdf/corollasport_spec_202607.pdf) · [ミラーを含む寸法](https://toyota.jp/faq/show/11674.html) |
| 人物 | 基準体格は立ったときの身長1.650 m、目の高さ1.535 m、左右の肩の外側までの幅0.433 m。産総研が1991–92年に計測した日本人の青年男女を合わせた中央値を参考にし、個々の歩行者には体格差を持たせています。[AIST人体寸法データベース](https://www.airc.aist.go.jp/dhrt/91-92/) · [身長](https://www.airc.aist.go.jp/dhrt/91-92/data/gif/B1.gif) · [内眼角高](https://www.airc.aist.go.jp/dhrt/91-92/data/gif/B2.gif) · [肩幅](https://www.airc.aist.go.jp/dhrt/91-92/data/gif/D2.gif) |
| 建物 | 渋谷の440棟はPLATEAUの建物形状を使用し、各棟の最下点が路面に合うよう高さ方向に平行移動します。他のシナリオはメートル単位で設計した架空の街並みです。[PLATEAUの座標と高さ](https://www.mlit.go.jp/plateau/learning/tpc03-4/) · [渋谷の建物寸法の検証](docs/plateau-data.md#対象範囲と座標) |

## 計測と性能

目標は1920×1080で60 FPS、CPUシミュレーション30 Hzです。達成を保証するものではありません。実際のFPSは端末、GPU、ブラウザ、ウィンドウサイズ、カメラ、密集度で変わります。

画面の **Frame time** はrequestAnimationFrameの間隔、**CPU render** はカリング・データ転送・コマンドエンコードを含むCPU経過時間、**Simulation step** はWorkerの固定ステップ計算時間です。GPU完了時間とは異なります。GPU timestamp計測は未実装であり、GPU時間を推定表示しません。`timestamp-query` / `indirect-first-instance` 等のオプション機能を要求しません。

`npm run benchmark` はCPUのみの再現可能な測定です。ブラウザ内のBenchmarkは、その時点の描画を含む計測です。高密度のBottleneckでは局所回避の負荷が大きくなるため、広場と分けて比較してください。

2026-11-18のPLATEAU渋谷の実機検証では、1920×1080のブラウザ画面（描画領域1920×1006）/ Balanced / Photo / 青固定で1,000〜20,000人を約120 FPSで描画しました。CPU計算は1,000人で8.32 ms/step、5,000人で37.92 ms/stepでした（各条件4秒の短時間計測）。描画と歩行計算は独立しているため、高いFPSでも30 Hzの歩行計算を維持できるとは限りません。初期人数は1,000人とし、現在の版で比較するときは、通行させる方向を指定し、信号が切り替わってから計測してください。

PLATEAU対応では、実データの経路接続・赤信号・衝突制約・大人数初期化、メッシュの完全性と非同期読み込みを追加検証しています。条件・人数別の数値・スクリーンショット・未検証範囲は [検証記録](docs/validation.md) に記載しています。

## 制約・拡張

- 軽量なSteeringモデルです。厳密なORCAや研究用途の歩行者モデル、物理的に完全な非貫通・群集圧力の保証はありません。過密状態では滞留や重なりが起こり得ます。
- 渋谷ステージの建物・道路はPLATEAU由来で、建物には元データの写真テクスチャを使用します。地面は平面化し、交差点と接続道路には空中写真に合わせた路面標示と色付き舗装を描画します。横断歩道・広場・車線・灯器の位置は地図に合わせて設定したモデルです。各方向の信号時間には上記の観測値を使います。2025年度版は以前に作成された地物も含み、現在の再開発状況や看板を保証するものではありません。歩行と走行は地上の同一平面で計算します。過密時には出口の歩道に滞留が生じ、車の進路に歩行者がいる間、その車が青でも待つ場合があります。
- Flow Fieldは静的シナリオ用です。動的障害物、NavMesh、個別のA*、マルチフロアは未実装です。
- glTF / スキニング / Animation Texture、GPU Computeによるカリング・シミュレーション、Indirect Draw、正確なGPU timestamp計測は将来の拡張です。
- GPUバッファは最大5,000人分を確保します。上限を引き上げる場合はシミュレーション密度、転送量、カリングを再評価してください。
- WebGPUのDevice loss・初期化失敗・WGSLコンパイル・Validation errorを診断します。Device loss後の自動復旧はせず、再読み込みを案内します。
- 描画とSimulationの境界は数値配列とメッセージのみです。SimulationをRust/WASMへ置き換え、同じSnapshot契約を維持できます。

実行時はアプリと同じ配信元から、渋谷メッシュ・写真画像・貼り付け座標を計約19MB読み込みます。1,606枚の元写真を近傍優先で縮小し、2048×2048の画像5枚（約6.1MB）にまとめています。外部CDN・PLATEAU API・地図画像へのアクセスは不要です。地図・メッシュ・写真データのSHA-256を照合し、異なる版のデータが混在した場合は読み込みエラーにします。

データ取得・再生成・座標系・出典は [PLATEAUデータの説明](docs/plateau-data.md) を参照してください。通常の起動・ビルドはPython不要です。渋谷の派生データはCC BY 4.0で使用し、出典は「3D都市モデル（Project PLATEAU）渋谷区（2025年度）を加工して作成」です。横断歩道等の校正には [地理院タイル](https://maps.gsi.go.jp/development/ichiran.html#seamlessphoto) を参照しています。コードのGPLライセンスとデータの出典・ライセンスは区別しています。

## 仕様参照

- [WebGPU specification](https://www.w3.org/TR/webgpu/)
- [WGSL specification](https://gpuweb.github.io/gpuweb/wgsl/)
- [Shibuya Crossing — Japan National Tourism Organization](https://www.japan.travel/en/spot/2177/)（ステージの着想）

## License

[GNU General Public License v3.0](LICENSE)

人物検出には [YOLOX-Tiny の公式ONNXモデル](https://github.com/Megvii-BaseDetection/YOLOX/releases/tag/0.1.1rc0)（[Apache-2.0](public/models/YOLOX-LICENSE.txt)）と [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/deploy.html)（[MIT](public/models/ONNXRuntime-LICENSE.txt)）を使用します。[同梱ファイルと検証値](public/models/NOTICE.txt)
