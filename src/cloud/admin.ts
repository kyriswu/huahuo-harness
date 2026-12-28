import { defaultAppIds } from '../shared/protocol.js';
import { authoringExample, branchExample, branchInstructions, linearExample } from './branch-authoring.js';
import { locatorDisplayText } from './chat-case-document.js';
import { flowDialogHtml, flowScript, flowStyles } from './run-flow-view.js';
import { flowSteps } from './run-flow-model.js';
import { maxChatCaseDocumentChars } from './chat-case-document.js';
import { deviceOnboardingHtml, deviceOnboardingStyles, firstSetupHtml } from './device-onboarding.js';
import { diagnosticSignals, diagnosticStages } from './diagnostic-labels.js';
import { formatExecutionDuration } from './execution-summary.js';
import { xctest74Help } from './mac-setup-guide.js';
import { failureGuidance, xctest74Message } from './failure-diagnosis.js';
import { handoffPresentation } from './handoff-presentation.js';

const brandLogo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABICAIAAADajyQQAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAASKADAAQAAAABAAAASAAAAACQMUbvAAAVE0lEQVRoBdWa+XMcx3XH557ZCydBEiAl8ZBsXZZl+UjKlR9SsSuVo+Jf8o86Vc4PccWOVZJtMa7IqpJtWRZFkQQBAgRx7r07Rz7v9czs7GIXpFz+wWosZrp7+h3f916/7p5dexyPbcu2Lizy2LazLJs/iseVJ5OW1uwK4eRRlZFtW4s4V4eJCrbIqQymRzuke6Zux3FcIS9Fl5XKQ4inIJhH8/qmiP7shmidVW2mnHDD+c5ClckjZ0YsvLRUXDAzYraZFSSzD8r2TESU44tKcS8JxIJ04hqYTz2toJrqN6RVwDmwgr7i5oqYsvr8cEsSKlV52j/RSWtzuJYkZcUwLJuEb1XE+TrA5nv8/NBFPc+QcI6sVA7CL0tbZTYxT7U397blqcenn3wVWhdYBMOBeWqOLbLBeaTPP/I87V+i59nyp4BdYIaqNnB9zpFVqr9o/RnyeTwF7Hlka16aDCxNd75iBjG+yEwTquep/XlUJWfm2JdzQJalKUu1Fl0rlRzlJSdkskrmmbXsx3wTEaZR7TGqSH9BW4zRLnpt2xHjwORLlJkFGsqJErNsMitJ4zRJtV/FFBdUyUHmK6SaW3oNv0zUAnChuvQWtEpaDBXhRR1DCVY6pMtxHNd1tUPZPutyHth8ijRNk8oeRWRVhCBY9RTasl5WZjhCWyGdPDTjFRdVUwR/yRmJHtic55o+U4MmLArG5o6X4vEYvggU+xmjltJBVYmTkklRKe6qoRCZsJ0Wod3SJZz4z4mI7qIInTWOY0x8jnROx7M8pjNnPBoT5kwuIxkBBpRKL1sV7mhmwJd9Fei5XcpH8yrwF76GSYWWKp2e71f65tHPZMXSUJWxGbtkQTWtKFIVFQMrjivJZgbbtus6WLo/GAyGQ0bRLMfOZWGYo72UylDjLlRCnxmVKqOkSlacFHFPtWSWJMA0ZeJK95QIbQLAdApdQVu6S3VyXKfb6d27//DB9vbh4VGtVn/j9Vcvra9urK/BAu7CWLh/iZJpXp6GPEu+MBSNPYxtJK4qbEBQVYUnc42HOTDww53du5/fPzs76/f7Iy1hGNL/6muvvP2NN2thDY0MvFnVzrVzKaoJS4DruQyp6DVFMOWxqSfawF2id/HAQAJVFdt5VJAQve1297N7QOrQ8n1/fX3NsR0/8CG+98UX//2zdx03Xl9dfWHrZi2KkiSp8iwETt/LWLBYeBLXEmCLykUeQ+PxaMTyYdKGQVj11TymZGOb3PV4/2B7e6dWq/m+d3JyGgQBg/FhEPgNSr3x7vu/rDcDP+yPh9m33vru5sYmyxQhZvjPBVlaEE2SNIUnFSmTaTDRaGoST7qJPf40lMv8hjDpnAya1HS4RAVCjk5Of/fJn3Z3965fv7a2ttpud4CK7HotarUaQEU/Yu+73/7W6Unvxa1bvcHZzt69T+/94eTsZLLDUEG5LL2VqFQLi2Aue+aqNAlFUmKpNkMN55JYQNArUSk2zW/SKwXF0b7XHzza3T84eErUbV65fHxyenR4yFPiMIoCphb/uMXFcY4TBsGg37es4F9++G/MZDywf7h7cnZ8dWMzCgGfGoMiSEp+07vxKj3y4X9eLq9mxRKVYSXchKxaZIgYn1J5RqwyQ3Z3n2zvPEbdWzdfGo/HxOF4PPK0AAlHudRdudAc8Qi0tfr9h482Lq2gXL1Wv361dtY53d1/sNRaW11ex3sVIbkaIrzQQJGJM+Yim3gsJy1vxmVls1KZwNXt6enp2RcPHnW7va2tq8Tbk4On3U4Xv0RRBJKIaWYmg4YquhJFURji3isbl45OxaW9Xnc0GjbqzaXWSi2qd3udvYP+pdWrge8TcQCBSqdSRQnjramOqcaCOVaMMe4pWnIXKxpPqqhHu3sf/+FT4vD2rRtpkjx8uN3tdskQRB1eajZboML2fDQESS0OPPEdt9WV5cFgBEMcSb45Ojlqdzq+F6wsrwaB92jv3nA0YLhIPFdM15wHxcgFwIRXnqAkiIuCDHmgTXA92N4hlq5vba6tre3t7R88fQoEcjel2WhQcdiyEij0OraZWrqJFXiUZqPOjGMvQu6GL8MGw8HRyfFoFLcaK1mW/OLXP42TRA2I0CkUGpOFWvPuC4Dh/jyUIZrlCFOEPTk4PDg8eeHatT4549EOL16jkBATRzFhZNNERsl9JaiAJNig1Dnhe26tFq2srKI6qPhjycWvNE47Z6ftsysb15m6D3fvQySaS6AURdqi38Tk0jNVFs+xGUCGqpjQ5NovHmxvXFo/Oj5mA8hixR8LC8AAgBLiI0XFXbwDMLlInSikwjUM/NWlFjDZujGXEGjciyhcB/k7b30P5ZP8BFjRW+NGzbEQ2zxghmKKjzka0yXeQySr08FTmfeoCxjmDOFHWjcusk0EMtCgklBUYIzWOldf7BAHvqf+d1IbV3F80AG2eHs4GtZ10RvHI6xWUUeqAk2VmenPm9ncdx4mVqYC0IyfMOt0Omz/llotPIWCjUYTRbG9AFDtxV2OQ46QD8lRXUQd8DTjYf9k74udP9z58L3/Ojk6BGd+NtYEaPYFZBT8uPf08WDQ1zjUUJzgUGiT5nTNnt7dTz3UmUCPAShZw8ShVEjQfXqazcb4eIyvJMYEiXy0iFcl5LTDrMnpeDg6PewdPuoe7mQ4wY6vOPHfb3Zdp48pxAWJhKMpMIeD5/lplpIwjXSYCjgNGYYxoBg+5z4vFKeHQZ3Lg6fWYJ4kMb7BE/hC3GFpNhdJMiIHaTuswlkSdw52hof3l8K4RqZcbmxe/04Q1WVsMnrh5OGjYThKY4KNnameYWR3AwcxoNoKccDDRoUeqp+AXDjBGLEYWI5mGqW2RI6um7TEgBqB8kTSICrJOdJ1/Xg8fPzZ77vbv1tfibZuvdy6etvyapbtGaMLnZekjVE6PBn127X6EsEs537hbAqayyizBRf2Reqirq5T70ljTlkM7PxgGIsUFaaAmEWigo7kygdIbJoGvU58di++d6eZdL729t9El1+ygqXM9izbB5jluBpU7AbTTOr8W0k8GqdjPAkHFgBYgl94aq5XW4gYVUEUkLq5LbheACynL5ka7ygfYGW84ckfGUw4wPfRb/vu71vZ0ZZ3Vr/cjG5+PwtXMn/JcmuWE6Cm0QfWhJmwIqCt1JdlW1aw4aDvBSH+ZgVTQbA2agiKUpMSUlnRwVMXgJXEUw+EEf/ikdlNjQjAnMwsJSb8JOkHwc7Oo7sf/2bFGwRry323s/b1VzOvaflNy40yQYVjJCMJmTrc4s1DGsOGSZpknGiFD5BYuNRRVcVyK0P6nAVg82hUsDCWkrPKawKKlZQwdKSH3OWL2z+488EnH3+EZgdeMj68X4/2r9686YSgCiT2FE6pk2CjpONsPAQprPC+4MwkuulgqoliuWwVOXcfPMPXsNXrolA0htUhheFy10nTHBbEnaRFTlM//9nP7t69G4X+VnD8zvX6leV1d9jo7D5YuvK65VRFoKIYUoGR3wfJsG07sksWCGJBsKk8mbnoYPOeVp7Ioy9XqlIrlMrctCtV7RAZ8i9HK8/j0PWT//z59qPdyw3rzdWzG1uXw+YGsyVsoNUw2fvMvbEiWyXZWOBemVcwFA5kjsERYWe7gbLkua0WE+dhMh1DpyT7gkpJVbrwoOhQ7rNKLkz3wkpLHgWGtfDNbZ5ZOIrjyQd3frO/v//Gpfi1K2G0emvo+Bi/HvByw3bDZjY4zY7u2esvWym6woSP3Hj5inPik/tpVmfuCSRYGyxSyYdJpygPVPGZrFxyNfD0WXExI4uW3J/lsSoTFSwBSUX2AOkv3vsl4fRPb61tNMKBv8rECD1e17DJcj3fTp3MCt2s/cQKIru5hd/UY5pzkNzfS3qHo2gpJoPkUiT2ZEnhaaE+gAQTl2KO0VE8ZFhVP4ZNygJgDFB+gkUr2iHctVjs4+8/eOiNT3/w2vqL1zaPBrzJsgPZB3tewE6IXYkktsQas65l7X0Cz2pcYeubS2byHH82HI27TuZEgkR2EQIKZyk4HSfRoU/0UU76nLfFwAwDkTKT7sWAlEHn5Ac3rK1La6nfHA8Tl3M8kDyXN4eO71qkTOaVZfNtBlCt3qE1HlqNDVK/mHncjnc+bDe+Pkiymu2wdBTWEyhqU0knxCAvecxmiv5p79Ca7lCtyssCYLnyRkY5WCoiTzamyTdebL10rWY1Lj3txLa8oeEwRhgCDbuzL5JphFHYZfGdhhxosk426trRkhUtJf/34/bxdu/2tzMWN+aYiTwNcYkRgS7/7E147ZOLRyWixfBURWTg4qLL/9zHwlxYFbbMzUObPUcUBjev1NavbDGZSI/1yF9qNgDFfJG5DjKLI5absjN0/MwNx+M0YYvL/Bmcxh/+pP+/P37qLmVu4PkhE0/VlYVRwkMOPnKekzNYlp20TzyX7SU8C0VE21yZuYqbzgXAlLAwiLkXLUXbajWdYW/7dx8QaSvNsB64VjK2k7Erc0SSBCc9wSYfl11i6oZxYsf9EX70brxh/+2/H8bW6dE28xBPE8QlKsEmxVlqLR+fHeE1TnyC3HzU3Bf76kJg5mHVRlXj6CaotvVGb/8T/+mHrSBhNniORRBiJ8mX+axXeGwjmHC4DmyWP+LdTX9Yu/H2d7/3r82s9/kf3//s3odnnSOyBq+2IhYQUo/nNeuNdvds9/Dx7c1brNEqXJcErU1sXNVquj7/3b0ElMVJKmH9JTDKcGRvT+EwNmK7ynu2T396yXrMsFHthWjjFcuvE0YCzRhdzpoc0eGUOhYpnfyfsHql4wE5MwgD+odpvHu0/6TdHYfLUeuaFzTxeLfXOzo7JHFebjQ3ll9qLa+EYUScG64oQ4VVVA64BK2WKihNrdmC5IHjjfurFNTNxJODoIOL3Kvf7KYvLXU/7XzyXvzkj0svf99qXbddv1iKZFpICpEpB6WZS1bmRm6jkWRx//gwajRub91+cdQ7az/d3blz3Bs+6Q6w5bXrr2yub8bZKi8okTWZUouCqKInhmT8gjkGKvGZ+ByLVKi0TY/uEpdbS1HY2k+2olvv2En35Lf/kT583xkcQaybWQlKk0yYcppRJKlk2CRqOEHDcsMkc5lEiVVvrdx+7e1//Oatr702evjDrebNRvOsE7m+vHiElTGoqFFoU9ynVCsb6H2Bx8AjkMo4NGRiDD1f8EZiOPbcoB42Lx21/fDq8kq2P9j7U3K617j5Hav1guXXAKPk4KGGI8UkHLdYtjiZkDAFmO1nnE1Hw/bnvxo+vNO4+spe9OYoXorqvCBiuslKPwVjxtAlmukKwFBVPDO3iNsU24S16EbaczF85kWjJHVr6RK74UH9aLC0fOOy397p/OlObfWu/8K3stplVipxvXzrq3YCGN9EJvrrT4DZ3mjMq52ONdhuRZ3hzX/YjS+7WaPVbHKaDsKId1XY0eTMWQ0nOs0+oQ2whah4rCgm2MSDZGKMLbgC3r/EcHe9eOgHrrwt7fWiUau+vNpO9h+Mfv8/zZtvZSu3UjdiFDGp3ub85nP4psf2gjQZWumgUc/aw/rj+JWuvRQ1IiD5YY1dGwkSK+DgUnETPpAapbmKSvPKglBkqMyjCZXUMDs9es3XUSvAmgnnSLAN/NTx66xISaPXr/ubzWh4OHr8R/vkUbr+mt2Ur06gR0s2XfKiTZx+VF+uMcf2d5+eDRtJGNW80A1qfsi3aRFpAxOwXIsJKpqIIooHlSb6ncO2EJiQKTtjJOFVcKdicgOVRJcunQZO6nlJHDhZUOPr82G9b4Xh1nJ3+7f7H/3q+vd+FG69anl1v95K03hwvNt58OuN199p98IjtmROy4k4GLCBjvSj+06fVyGeCUKMrHNC1M/VQJlCn3OgdBgLwvkHAkYT2mg4pMrsncRA7jY6pLCosbDJXzJm1ZON02jAFiO0Rm42Gnbb6eBpOHqy89G7BweH11795u2/+xEvfTqfvxfXriWtl0exl3pRbHkcN10fd7HZZJ8lW07WqBwVUAyGPFgkqsknvIEWlFqqEHAJbpjvMfOMK/vA4WDgcsgtjkOlmWAIu3yJZGMoqcvhPSrXlC+HxgMncf2Gawf1dm8lfKN1o/2gVvfT2nJm+8Htf+63Y/KhFfo0ORIQn64HNgNJ3sQajeUqqVXdoxLpSMaxH4UGjCgxXRgLtPnASi+LzRwHr8oGV39yJIKKIjXa4lARrw07gYbBrp+O/QHf3JGvWZBInc3NcG0tHoX9Xq+1dtkb9cZI52W+G/DGmM00I7Ejk2rWUaKnTgWE6U8SdIgsbqJMRZ9CLwaLx4Su6Jq9Q0e889sTWGBFg20yiF5iVjEZbeRbOv3diqjA9sr1E37uYAUOG/mg1ljZwMXxIOsNE8tvOPyYzSP9aNSBShILZx5jHxjlVdPBFRFxwu8KE77+FWtO9JhTA9hCVIYj7MjjfAmGFhwidWZVSASVJF/Rgy9dc63YGQJNzlq8pWJhiMfs/9POIGZ3lQRLI5vDKL6St8KSKKVQkSJCjeDKAVdQ2vx8hO8nZIuIAQwUOk3l/HX+JtiMA4NJIex9MdVoKN8Xiz66LS5nXZWpgW32yrJflg0zb6xjvsXQfTBJnrBVMJIbxEVFQtfthbqhqiyqw5OXWUDCVJxl872I2FOtWRVfqV8EjGEwLbHx1h54/FbHvL83kVJhlYsx2ISSAgfIJMHmv9sQywulRKypm2uVT16XpU5QUTAlaxr7K/EqvXC4EBUcFiSPQg4sUI55yismLr78xFN+gURBnkYN10mRhvQLSL1L2/RVogZgU1QMEFbSbfrFZ2a8IuGCY9UCetOnMuaC8gxgUCo25ImhSH7yXltngjKd6FKoWmqcKyqUqrBR1DQvUKh8hNy8LjXzj4Wlb/KoHH2u8mxgVUaiIlKMT4zZZYWhB2kGUqGNkaQOL7sYMdn25aoIy1mtjAiuWuAvRiq4PA8q6C6aY/NkytxBE/kzrjCyp7UzOlT1NaxK3RhefTrNqhiVA/7SkFSjC+fYjGxDkJtPduqUfIgYtUCbD8OR+rRkUvGVRNY5aKVLYFA4a7pqOD/n9SKPPSeLv85hFTv+dSr452r1VQVWTsRFwL+qwBbhKfu/qsDKnFQiKbOncab8lGlmEAld1wpJ7OapNKVhSLR/hkz2GcJGCblTNyTSlzel23DUHuFmiArGLIVGtA4zYyGalEIBwz7XO++kleOQlyu2/f9covgmW6cwugAAAABJRU5ErkJggg==';

import { devPanel, devScript, devStyles } from '../dev/admin.js';
import { releasePanel, releaseScript, releaseStyles } from './promotions/admin.js';

function buildVersionFields(prefix: 'batch' | 'chat') {
  return `
            <label class="wide" for="${prefix}-install-mode">测试版本
              <select id="${prefix}-install-mode">
                ${prefix === 'batch' ? '<option value="original">沿用原批次的版本设置</option>' : ''}
                <option value="">使用手机已安装的版本</option>
                ${prefix === 'batch' ? '<option value="local">上传本地 APK</option>' : ''}
                <option value="hosted:latest">Android · 版本库最新版</option>
                <optgroup data-hosted label="Android · 指定版本"></optgroup>
                <option value="android_oss">Android · APK 下载链接</option>
                <option value="ios_testflight">iOS · TestFlight</option>
              </select>
            </label>
            <fieldset class="wide" id="${prefix}-oss-fields" hidden disabled>
              <div class="fields">
                <label class="wide" for="${prefix}-oss-url">APK 下载链接
                  <input id="${prefix}-oss-url" type="url" maxlength="4096" autocomplete="off" spellcheck="false" placeholder="https://…">
                </label>
                <label class="wide" for="${prefix}-file-hash">APK SHA-256
                  <input id="${prefix}-file-hash" maxlength="64" autocomplete="off" spellcheck="false" placeholder="64 位十六进制字符">
                </label>
                <label for="${prefix}-delivery">由谁安装
                  <select id="${prefix}-delivery"><option value="phone">在手机确认安装</option><option value="runner">由 Mac 执行器安装</option></select>
                </label>
                <label for="${prefix}-android-version">预期版本（versionName）
                  <input id="${prefix}-android-version" maxlength="80" autocomplete="off" spellcheck="false" placeholder="例如 1.4.2">
                </label>
              </div>
            </fieldset>
            <fieldset class="wide" id="${prefix}-testflight-fields" hidden disabled>
              <div class="fields">
                <label class="wide" for="${prefix}-testflight-url">TestFlight 邀请链接
                  <input id="${prefix}-testflight-url" type="url" maxlength="4096" autocomplete="off" spellcheck="false" placeholder="https://testflight.apple.com/join/…">
                </label>
                <label for="${prefix}-ios-version">预期版本
                  <input id="${prefix}-ios-version" maxlength="80" autocomplete="off" spellcheck="false" placeholder="例如 1.4.2">
                </label>
                <label for="${prefix}-ios-build">预期构建号
                  <input id="${prefix}-ios-build" maxlength="80" autocomplete="off" spellcheck="false" placeholder="例如 42">
                </label>
              </div>
            </fieldset>
            <label id="${prefix}-install-timeout-field" for="${prefix}-install-timeout" hidden>安装等待上限（秒，选填）
              <input id="${prefix}-install-timeout" type="number" min="10" max="600" step="1" inputmode="numeric" disabled>
            </label>`;
}

export const adminHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>登录 · 花火Harness</title>
  <link rel="icon" type="image/png" href="${brandLogo}">
  <style>
${deviceOnboardingStyles}
${flowStyles}
    :root {
      color-scheme: light;
      --canvas: #f6f5f2;
      --surface: #fff;
      --recessed: #faf9f7;
      --border: #e4e0da;
      --line: #eeeae5;
      --ink: #24211e;
      --secondary: #524c45;
      --muted: #6d665e;
      --accent: #a93c28;
      --accent-deep: #8b3020;
      --accent-fill: #c95639;
      --accent-wash: #faf0eb;
      --sidebar: #262321;
      --sidebar-text: #d0c8c0;
      --sidebar-muted: #afa59c;
      --danger: #a33432;
      --platform-android: #5074b4;
      --platform-ios: #368f92;
      --live: #27734e;
      --running: #326caf;
      --radius: 12px;
      --control-radius: 8px;
      --mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
      font: 14px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--ink);
      background: var(--canvas);
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body, h1, h2, h3, p { margin: 0; }
    a { color: inherit; }
    button, input, select, textarea { font: inherit; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    ::selection { color: var(--ink); background: #f2d4c5; }
    h1 { font-size: clamp(28px, 2.8vw, 36px); line-height: 1.2; font-weight: 550; }
    h2 { font-size: 17px; line-height: 24px; font-weight: 600; }
    h3 { font-size: 14px; font-weight: 600; }
    #workbench { display: grid; grid-template-columns: clamp(170px, 13.5vw, 216px) minmax(0,1fr); min-height: 100dvh; }
    .app-header { border-inline-end: 1px solid var(--border); background: #f3f1ee; }
    .app-bar { position: sticky; top: 0; display: flex; flex-direction: column; height: 100dvh; padding: 22px 14px 14px; gap: 24px; }
    .brand { display: inline-flex; align-items: center; gap: 12px; color: inherit; text-decoration: none; flex: none; }
    .brand img { display: block; width: 36px; height: 36px; border-radius: 9px; }
    .brand { padding-inline: 6px; }
    .brand-name { font-size: 18px; font-weight: 650; line-height: 1.25; white-space: nowrap; }
    .brand-name small { display: block; color: var(--muted); font-size: 12px; font-weight: 450; }
    .app-nav { display: grid; align-content: start; gap: 18px; min-height: 0; overflow-y: auto; padding: 3px; margin: -3px; }
    .nav-section { display: grid; gap: 2px; }
    .nav-section:not(:has(a:not([hidden]))) { display: none; }
    .nav-section small { padding: 0 12px 3px; color: var(--muted); font-size: 12px; }
    .app-nav a { display: block; padding: 8px 12px; color: var(--secondary); border-radius: 8px; text-decoration: none; }
    .app-nav a:hover { color: var(--ink); background: var(--line); }
    .app-nav a[aria-current="page"] { color: var(--accent-deep); background: #f3e4dc; font-weight: 650; }
    .menu-toggle { display: none; }
    .workspace-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 14px; font-size: 12px; color: var(--muted); }
    .workspace-bar .toolbar { gap: 6px; }
    .workspace-bar .icon-button { border: 0; background: transparent; color: var(--secondary); border-radius: 6px; padding: 0 8px; min-height: 32px; font-size: 20px; cursor: pointer; }
    .workspace-bar .icon-button:hover { background: var(--line); }
    ${devStyles}
    ${releaseStyles}
    main { width: 100%; max-width: 1600px; margin-inline: auto; min-width: 0; padding: 16px 24px 48px; }
    .page-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px 24px; margin-bottom: 24px; }
    .page-heading h1:focus { outline: none; }
    .page-toolbar { justify-content: flex-end; }
    .page-toolbar .stamp { font-size: 12px; }
    #new-run-link { display: inline-flex; align-items: center; text-decoration: none; }
    body:has(#workbench[hidden]) { background: var(--sidebar); }
    .login-view {
      display: grid;
      place-items: center;
      min-height: 100vh;
      min-height: 100dvh;
      padding: 24px;
    }
    .login-card {
      width: min(100%, 400px);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: clamp(24px, 6vw, 40px);
      background: var(--surface);
    }
    .login-card img { display: block; border-radius: 10px; }
    .login-card h1 { margin: 16px 0 24px; font-size: 26px; }
    .login-fields { display: grid; gap: 16px; }
    .login-fields label { gap: 8px; }
    .login-fields input, .login-fields .button { min-height: 44px; }
    .login-fields input { padding-inline: 12px; font-size: 16px; }
    .login-fields .button { margin-top: 4px; }
    .login-card .notice:empty { margin: 0; }
    .login-card .notice:not(:empty) { margin-top: 12px; }
    .session-check { color: var(--sidebar-text); }
    .session-check p { animation: show-session-check 0s 250ms both; }
    @keyframes show-session-check { from { opacity: 0; } to { opacity: 1; } }
    #access-note { margin: 0 0 16px; font-size: 13px; }
    .panel {
      min-width: 0;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
    }
    .panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 20px; }
    .panel-heading .text-button { flex: none; }
    .muted, .panel-count { color: var(--muted); }
    .panel-count { font-size: 13px; white-space: nowrap; }
    .device-filter { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 8px 12px; }
    .device-filter label { margin: 0; }
    .device-filter select { width: auto; min-width: 112px; max-width: min(250px, 46vw); }
    .overview { display: grid; gap: 24px; }
    .fleet-layout { display: grid; grid-template-columns: minmax(0, 1.85fr) minmax(265px, .85fr); gap: 20px; align-items: start; }
    .overview-side { display: grid; min-width: 0; gap: 12px; }
    .back-overview { display: inline-block; margin-bottom: 8px; color: var(--secondary); text-underline-offset: 3px; }
    .batch-filters, .batch-pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 0 20px 14px; }
    .batch-filters input { flex: 1 1 160px; width: auto; max-width: 380px; min-width: 0; }
    .batch-filters select { width: auto; max-width: 100%; }
    .batch-pagination { justify-content: flex-end; padding-block: 12px; border-top: 1px solid var(--line); }
    .batch-pagination span { margin-inline-end: auto; font-variant-numeric: tabular-nums; color: var(--secondary); }
    .fleet-ratios { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 12px; padding: 0 12px; }
    .fleet-ratios > div + div { border-inline-start: 1px solid var(--border); padding-inline-start: 20px; }
    .fleet-ratios dt { color: var(--secondary); font-size: 14px; }
    .fleet-ratios dd { color: var(--muted); font-size: 20px; line-height: 1.35; font-variant-numeric: tabular-nums; }
    .fleet-ratios strong, .mix-total strong { font-size: clamp(28px,2.4vw,36px); font-weight: 600; color: var(--ink); }
    .fleet-history .fleet-counts { grid-template-columns: repeat(2,minmax(0,1fr)); padding: 0 18px 10px; }
    .fleet-history .fleet-counts dd { font-size: clamp(20px,1.85vw,28px); }
    .fleet-history .fleet-other { margin: 0 20px; padding: 12px 0; font-variant-numeric: tabular-nums; }
    .fleet-ranks { gap: 6px 12px; align-items: baseline; margin: 0 20px 14px; font-size: 13px; }
    .fleet-ranks dd { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; }
    .fleet-ranks .text-button { text-align: start; overflow-wrap: anywhere; }
    .fleet-ranks small { color: var(--muted); font-variant-numeric: tabular-nums; }
    .overview-track { display: flex; height: 9px; margin: 6px 18px 14px; border-radius: 6px; background: var(--line); overflow: hidden; }
    .overview-track > span { min-width: 0; }
    #overview-passed { color: var(--live); }
    #passed-bar { background: var(--live); }
    #failed-bar { background: var(--danger); }
    .history-metrics { display: block; margin: 0 18px; }
    .history-metrics > div, .distribution-row, .distribution-labels { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
    .history-metrics > div { border-top: 1px solid var(--line); padding-block: 7px; }
    .history-metrics dd { font-weight: 600; font-variant-numeric: tabular-nums; }
    .fleet-history { position: relative; padding-bottom: 6px; }
    .history-details { border: 0; margin: 0 18px; padding: 0; color: var(--secondary); font-size: 12px; }
    .history-details[open] { border-top: 1px solid var(--line); padding-block: 6px; }
    .history-details > summary { position: absolute; inset-block-start: 8px; inset-inline-end: 12px; }
    .history-details p:not(:empty) { margin-top: 6px; }
    .history-details .fleet-ranks, .history-details .fleet-other { margin: 6px 0 0; padding: 0; border: 0; }
    .distribution-rows { padding: 0 18px 12px; }
    .distribution-labels { font-size: 12px; color: var(--muted); padding-bottom: 4px; }
    .distribution-row { width: 100%; padding: 8px 6px; border: 0; border-top: 1px solid var(--line); color: var(--ink); background: transparent; cursor: pointer; font-variant-numeric: tabular-nums; }
    .distribution-row:hover, .distribution-row[aria-pressed=true] { background: var(--recessed); }
    .distribution-row[aria-pressed=true] { box-shadow: inset 2px 0 var(--accent); font-weight: 650; }
    .distribution-row:focus-visible { outline-offset: -2px; }
    .distribution-row .legend { display: inline-flex; align-items: center; gap: 8px; }
    .legend i { width: 9px; height: 9px; border-radius: 2px; }
    .android-fill { background: var(--platform-android); }
    .ios-fill { background: var(--platform-ios); }
    .fleet-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
    .fleet-filters select { width: auto; min-height: 30px; max-width: min(12rem,43vw); font-size: 12px; padding: 2px 6px; }
    .filter-chip { background: var(--surface); border: 1px solid var(--border); color: var(--secondary); border-radius: 6px; cursor: pointer; padding: 2px 8px; min-height: 28px; font-size: 12px; }
    #attention-filter { border-color: #d5ad77; color: #83511b; }
    #attention-filter[aria-pressed=true] { background: #fbecd7; }
    #clear-platform { color: var(--accent-deep); background: var(--accent-wash); }
    .analysis { display: grid; gap: 20px; }
    .platform-mix { display: grid; grid-template-columns: minmax(150px,.55fr) minmax(0,1fr); align-items: center; column-gap: 30px; padding: 20px; }
    .mix-total { font-size: 14px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .mix-labels { display: flex; justify-content: space-between; gap: 12px; font-weight: 550; font-variant-numeric: tabular-nums; }
    .mix-track, .volume-track { overflow: hidden; border-radius: 4px; background: var(--line); }
    .mix-track { margin: 6px 0; height: 10px; display: flex; }
    .mix-track i, .volume-track i { display: block; height: 100%; }
    #mix-android-bar, .volume-track i { background: #527668; }
    #mix-ios-bar { background: #ae6750; }
    .analysis-table { font-variant-numeric: tabular-nums; }
    .analysis-table tbody th { background: transparent; color: var(--ink); font-size: 14px; white-space: normal; }
    .analysis-table .volume-track { display: block; width: min(100%,100px); height: 4px; margin-top: 4px; }
    .analysis-table .subline { margin-top: 2px; }
    .analysis-table .has-failures { color: var(--danger); }
    .analysis-table .text-button { padding: 0; min-height: 24px; }
    .fleet-counts {
      display: grid;
      gap: 20px; margin: 0; padding: 4px 0 14px;
    }
    .fleet-counts dt { color: var(--secondary); font-size: 13px; }
    .fleet-counts dd { margin-top: 6px; font-size: clamp(24px, 2.45vw, 35px); font-weight: 550; line-height: 1.18; font-variant-numeric: tabular-nums; }
    .fleet-other { padding-top: 10px; border-top: 1px solid var(--border); color: var(--muted); font-size: 13px; }
    #overview-failed[data-alert] { color: var(--danger); }
    .fleet-counts small, .fleet-subtitle { color: var(--muted); font-size: 12px; }
    .fleet-head { display: flex; justify-content: space-between; gap: 12px; padding: 18px 20px 16px; align-items: center; }
    .fleet-head .text-button { flex: none; }
    .fleet-subtitle { margin-top: 4px; font-variant-numeric: tabular-nums; }
    .runner-head { display: flex; flex-wrap: wrap; gap: 4px 9px; align-items: center; padding: 8px 16px; background: var(--recessed); border-block: 1px solid var(--line); cursor: pointer; list-style: none; }
    .runner-head::-webkit-details-marker { display: none; }
    .runner-head::before { content: ''; width: 7px; height: 7px; border: solid var(--secondary); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); margin-inline-end: 2px; }
    .runner-group[open] > .runner-head::before { transform: rotate(45deg); }
    .runner-head:focus-visible { outline-offset: -2px; }
    .runner-head h3 { font-size: 14px; overflow-wrap: anywhere; }
    .runner-head .runner-count { margin-inline-start: auto; font-size: 12px; white-space: normal; }
    .runner-group { container-type: inline-size; border: 0; border-radius: 0; padding: 0; }
    .runner-group:has(.connection-report[open], .step-observations[open]) { position: relative; z-index: 2; }
    .runner-group:last-child { border-radius: 0 0 var(--radius) var(--radius); }
    .runner-empty { margin: 0; padding: 14px 20px; font-size: 13px; color: var(--muted); }
    .fleet-devices, .pending-connections ul { list-style: none; margin: 0; padding: 0; }
    .fleet-device, .device-columns { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,.85fr) minmax(0,1.35fr) 32px; gap: 5px 14px; align-items: center; padding: 8px 14px; }
    .fleet-device { position: relative; min-height: 56px; --progress-ink: var(--running); --progress-track: #e4ebf4; }
    .device-columns { font-size: 12px; color: var(--muted); background: var(--recessed); }
    .fleet-device[data-attention] { background: #fff8ed; --progress-ink: #a66a21; --progress-track: #eedfc9; }
    .fleet-next { display: grid; gap: 4px; min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
    .fleet-next .text-button { justify-self: start; text-align: start; }
    .wireless-choice { display: grid; gap: 4px; min-width: 0; }
    .wireless-actions { display: flex; align-items: center; gap: 4px 10px; flex-wrap: wrap; }
    .wireless-actions:empty { display: none; }
    .wireless-actions select { max-width: 100%; width: auto; min-width: 0; min-height: 32px; font-size: 13px; }
    .fleet-review { display: grid; gap: 5px; padding-block: 4px; color: var(--ink); }
    .review-evidence { display: flex; align-items: flex-start; gap: 10px; }
    .review-evidence p { margin: 0; }
    .review-evidence .subline { display: block; margin-top: 3px; }
    .review-photo { flex: none; cursor: zoom-in; }
    .review-photo img { display: block; width: auto; height: auto; max-width: 76px; max-height: 104px; border: 1px solid var(--border); border-radius: 5px; }
    .review-actions { display: flex; gap: 4px 12px; flex-wrap: wrap; align-items: center; }
    .review-actions .button { min-height: 32px; font-size: 13px; padding: 3px 10px; }
    .fleet-link-state { color: var(--muted); font-size: inherit; }
    .fleet-link-state::before { content: '·'; color: var(--muted); margin-inline-end: 6px; }
    .fleet-link-state.online { color: var(--live); }
    .fleet-device + .fleet-device { border-top: 1px solid var(--line); }
    .fleet-identity .entity { line-height: 1.4; }
    .fleet-identity .fleet-meta { display: flex; flex-wrap: wrap; gap: 0 7px; align-items: baseline; }
    .fleet-note { margin: 0; font-size: 13px; line-height: 1.5; color: var(--secondary); overflow-wrap: anywhere; }
    .fleet-device .subline { margin-top: 2px; }
    .fleet-task { display: grid; align-items: start; gap: 3px; min-width: 0; }
    .fleet-task .tag { justify-self: start; white-space: normal; }
    .fleet-task .text-button { justify-self: start; min-height: 20px; padding: 0; text-align: start; white-space: normal; overflow-wrap: anywhere; }
    .work-caption { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .fleet-task .work-title { color: var(--ink); font-weight: 600; line-height: 1.4; }
    .row-progress { position: absolute; inset-inline: 0; inset-block-end: 0; appearance: none; width: 100%; height: 3px;
      margin: 0; border: 0; background: var(--progress-track); color: var(--progress-ink); pointer-events: none; }
    .row-progress::-webkit-progress-bar { background: var(--progress-track); }
    .row-progress::-webkit-progress-value { background: var(--progress-ink); }
    .row-progress::-moz-progress-bar { background: var(--progress-ink); }
    .pending-connections { padding: 16px 20px; border-top: 1px solid var(--line); }
    .pending-connections h3 { font-size: 15px; }
    .pending-connections li { margin-top: 10px; }
    .table-scroll { overflow-x: auto; border-radius: 0 0 var(--radius) var(--radius); }
    table { border-collapse: collapse; width: 100%; text-align: left; font-size: 14px; }
    #batch-list table { min-width: 540px; }
    #device-list table { min-width: 680px; }
    th { color: var(--secondary); font-size: 12px; font-weight: 550; background: var(--recessed); white-space: nowrap; }
    th, td { padding: 12px 16px; border-block-start: 1px solid var(--line); vertical-align: middle; }
    th:first-child, td:first-child { padding-inline-start: 20px; }
    th:last-child, td:last-child { padding-inline-end: 20px; }
    tr:focus-within, tbody tr:hover { background: var(--recessed); }
    .nowrap { white-space: nowrap; }
    .entity { display: block; font-weight: 550; overflow-wrap: anywhere; }
    .stamp, .identifier { font-variant-numeric: tabular-nums; }
    .stamp { white-space: nowrap; }
    .identifier { font: 12px/1.5 var(--mono); white-space: normal; overflow-wrap: anywhere; }
    .subline { display: block; color: var(--muted); font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; }
    .subline.identifier { font-family: var(--mono); }
    .empty { padding: 24px 20px; border-top: 1px solid var(--line); color: var(--muted); }
    .tag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 550;
      background: #f2efec;
      color: #5e5952;
    }
    .tag::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
    .tag.good { background: #edf4ee; color: #336047; }
    .tag.active { background: var(--accent-wash); color: var(--accent-deep); }
    .tag.warning { background: #f7eddc; color: #7a4d1f; }
    .tag.danger { background: #f9ebea; color: var(--danger); }
    .button {
      cursor: pointer;
      border: 1px solid #d9d3cc;
      background: var(--surface);
      color: var(--ink);
      border-radius: var(--control-radius);
      padding: 8px 12px;
      min-height: 40px;
      font-weight: 550;
      white-space: nowrap;
    }
    .button:hover:not(:disabled) { background: #f4f1ed; border-color: #c9c0b7; }
    .button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .button.primary:hover:not(:disabled) { background: var(--accent-deep); border-color: var(--accent-deep); }
    .button:disabled { opacity: .55; cursor: default; }
    .text-button {
      display: inline-flex;
      align-items: center;
      border: 0;
      background: none;
      padding: 4px 0;
      min-height: 32px;
      cursor: pointer;
      color: var(--accent-deep);
      font-weight: 550;
      text-decoration: none;
      text-underline-offset: 4px;
    }
    .text-button:hover:not(:disabled) { text-decoration: underline; }
    .text-button:disabled { color: var(--muted); cursor: wait; }
    .device-action { display: flex; margin-top: 4px; white-space: nowrap; }
    .device-message { padding: 0 20px 16px; }
    .handoff-panel { border-bottom: 1px solid var(--line); }
    .handoff-panel .notice { padding-inline: 20px; }
    .handoff-panel .toolbar { flex-wrap: wrap; }
    .handoff-panel label { max-width: 580px; }
    .handoff-thread { margin: 12px 0; padding-inline-start: 1.4em; max-width: 68ch; }
    .handoff-thread li { margin: 8px 0; overflow-wrap: anywhere; }
    .chat { max-width: 1040px; }
    .chat[open] { display: flex; flex-direction: column; }
    .chat .panel-heading { flex-shrink: 0; border-bottom: 1px solid var(--line); }
    .chat-log { display: grid; align-content: start; gap: 20px; min-height: min(232px, 25vh); max-height: min(58vh, 560px); overflow-y: auto; padding: 20px 24px; background: var(--recessed); }
    .chat-empty { padding: 28px 4px; display: grid; gap: 4px; color: var(--muted); }
    .chat-empty h3 { color: var(--ink); font-size: 17px; }
    .chat-turn { display: grid; gap: 12px; }
    .chat-user { justify-self: end; max-width: min(85%, 720px); background: #f4eae3; padding: 12px 16px; border-radius: 12px; }
    .chat-agent { justify-self: start; width: min(100%, 760px); padding: 12px 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
    .chat-message { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-actions { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-top: 12px; }
    .chat-document-preview { max-height: 260px; overflow: auto; margin: 8px 0 0; padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--recessed); font: inherit; }
    .chat-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; color: var(--muted); font-size: 12px; margin-bottom: 4px; }
    .chat-files, .chat-events, .chat-cases { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 4px; }
    .chat-files li, .chat-events li, .chat-cases li { min-width: 0; overflow-wrap: anywhere; }
    .chat-files li, .chat-events li { color: var(--muted); font-size: 13px; }
    .chat-cases li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 13px; }
    .chat-cases .subline { flex-basis: 100%; }
    .chat-agent .toolbar { margin-top: 8px; }
    .chat-composer { flex-shrink: 0; padding: 16px 20px 20px; border-top: 1px solid var(--line); }
    .chat-next-step { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; padding: 10px 12px; margin-bottom: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--recessed); }
    .chat-next-step p { flex: 1 1 230px; min-width: 0; margin: 0; }
    .chat-next-step .button { white-space: nowrap; }
    .chat-composer textarea { min-height: 88px; max-height: 240px; font: inherit; background: var(--surface); padding: 12px; }
    .chat-controls { display: grid; grid-template-columns: max-content max-content minmax(120px, 240px) 1fr max-content; gap: 8px; align-items: center; margin-top: 8px; }
    .chat-controls .send { grid-column: 5; }
    .chat-attachments { display: flex; flex-wrap: wrap; gap: 8px; padding: 0; margin: 8px 0 0; list-style: none; }
    .chat-attachment { display: inline-flex; min-width: 0; max-width: 100%; align-items: center; gap: 8px; padding: 0 8px; border: 1px solid var(--line); border-radius: 8px; font-size: 13px; color: var(--muted); }
    .chat-attachment span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
    .chat-attachment button { justify-content: center; min-width: 28px; font-size: 16px; }
    .chat-build { margin-top: 8px; }
    .chat-build pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-build > .fields { margin-top: 8px; }
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; white-space: nowrap; clip-path: inset(50%); border: 0; }
    fieldset { min-width: 0; padding: 0; border: 0; margin: 0; }
    label { display: grid; min-width: 0; gap: 4px; font-size: 13px; font-weight: 550; }
    input, select, textarea { border-radius: var(--control-radius); border: 1px solid #d9d3cc; background: var(--surface); color: var(--ink); width: 100%; min-width: 0; min-height: 40px; padding: 8px; }
    input::placeholder, textarea::placeholder { color: var(--muted); }
    input:disabled, select:disabled, textarea:disabled { background: var(--recessed); color: var(--muted); }
    textarea { resize: vertical; font: 13px/1.55 var(--mono); min-height: 132px; background: var(--recessed); tab-size: 2; }
    details { border: 1px solid var(--border); padding: 8px 12px; border-radius: 8px; }
    summary { cursor: pointer; font-weight: 550; }
    .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .wide { grid-column: 1 / -1; }
    .label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .help { color: var(--muted); font-size: 12px; font-weight: 400; }
    .dispatch-button { margin-top: 16px; }
    .notice { color: var(--muted); margin-top: 8px; overflow-wrap: anywhere; white-space: pre-wrap; }
    .notice.error { color: var(--danger); }
    .notice.success { color: #336047; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    dialog { color: var(--ink); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); padding: 0; width: min(720px, calc(100% - 32px)); max-height: 85vh; overflow: auto; box-shadow: 0 16px 48px #25211e20; }
    dialog::backdrop { background: rgb(30 25 21 / .55); }
    .dialog-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 20px; border-bottom: 1px solid var(--line); }
    .dialog-content { padding: 16px 20px 24px; }
    .detail-block { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
    dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; margin: 0; }
    dt { color: var(--muted); }
    dd { margin: 0; overflow-wrap: anywhere; }
    .event-list { padding-inline-start: 24px; margin: 8px 0 0; }
    .event-list li { margin: 4px 0; overflow-wrap: anywhere; }
    .evidence { display: block; width: auto; height: auto; max-width: 100%; max-height: 55vh; margin: 12px 0 0; border: 1px solid var(--border); border-radius: 8px; }
    .step-observations { position: relative; margin-top: 4px; }
    .step-observations summary { display: flex; align-items: flex-start; gap: 7px; line-height: 1.5; color: var(--muted); cursor: pointer; overflow-wrap: anywhere; }
    .step-observations summary::-webkit-details-marker { display: none; }
    .step-observations summary::before { content: ''; flex: 0 0 8px; height: 8px; margin-top: calc(.75em - 4px); border-radius: 50%; background: currentColor; }
    .step-observations[data-live] summary::before { background: #438065; }
    .step-observations ol { margin: 0; padding-inline-start: 20px; }
    @keyframes step-observed { 50% { opacity: .45; box-shadow: 0 0 0 4px #43806530; } }
    @media (prefers-reduced-motion: no-preference) {
      .step-observations[data-live] summary::before { animation: step-observed 2s ease-in-out infinite; }
      .button, .text-button { transition: background-color 140ms cubic-bezier(.22, 1, .36, 1), border-color 140ms cubic-bezier(.22, 1, .36, 1), color 140ms cubic-bezier(.22, 1, .36, 1); }
    }
    @media (max-width: 1100px) {
      .app-bar { padding-inline: 24px; gap: 24px; }
      main { padding-inline: 24px; }
    }
    @media (max-width: 760px) {
      .app-bar { min-height: 52px; padding-inline: 16px; }
      .brand img { width: 32px; height: 32px; }
      main { padding: 24px 16px 36px; }
      .page-heading { margin-bottom: 16px; }
      .page-toolbar { justify-content: flex-start; }
      .overview { gap: 16px; }
      .fleet-layout { grid-template-columns: minmax(0,1fr); gap: 16px; }
      .fleet-ratios { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; }
      .fleet-history .fleet-counts { grid-template-columns: repeat(4,minmax(0,1fr)); }
      .chat-log { padding-inline: 16px; }
    }
    @media (max-width: 480px) {
      .panel-heading, .fleet-head, .runner-head, .runner-empty, .pending-connections, .chat-composer { padding-inline: 12px; }
      .fleet-counts { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 14px 12px; }
      .fleet-history .fleet-counts { grid-template-columns: repeat(2,minmax(0,1fr)); }
      .platform-mix { grid-template-columns: minmax(0,1fr); gap: 12px; padding: 16px; }
      .analysis-table thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
      .analysis-table, .analysis-table tbody { display: block; }
      .analysis-table tbody tr { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 7px 12px; padding: 12px; border-top: 1px solid var(--line); }
      .analysis-table tbody th, .analysis-table td { border: 0; padding: 0; }
      .analysis-table tbody th, .analysis-table td:last-child { grid-column: 1 / -1; }
      .analysis-table td::before { content: attr(data-label); display: block; color: var(--muted); font-size: 12px; }
      .analysis-table td:last-child::before { display: inline; margin-right: 8px; }
      .fleet-task .text-button { min-height: 24px; }
      .chat-controls { grid-template-columns: max-content minmax(0, 1fr) max-content; }
      .chat-controls #chat-copy-prompt { grid-column: 2 / -1; justify-self: start; }
      .chat-controls select { grid-column: 1 / 3; }
      .chat-controls .send { grid-column: 3; }
      .dialog-heading, .dialog-content { padding-inline: 12px; }
      .fields { grid-template-columns: minmax(0, 1fr); }
      .page-toolbar { width: 100%; }
      .page-toolbar .stamp { flex-basis: 100%; order: 1; }
      #batch-list table { min-width: 0; table-layout: fixed; }
      #batch-list th, #batch-list td { padding-inline: 8px; font-size: 13px; }
      #batch-list th:nth-child(2) { width: 52px; }
      #batch-list th:nth-child(3) { width: 72px; }
      #batch-list th:nth-child(4) { width: 72px; }
      #batch-list .toolbar { gap: 0 8px; }
      #device-list table { table-layout: fixed; }
      #device-list th:nth-child(1) { width: 132px; }
      #device-list th:nth-child(2) { width: 156px; }
    }
    .account-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: auto; padding: 12px 6px 0; border-top: 1px solid var(--border); font-size: 12px; }
    #disconnect { border: 0; background: transparent; color: var(--secondary); cursor: pointer; padding: 5px 0; }
    #disconnect:hover { color: var(--accent-deep); text-decoration: underline; }
    .runner-head .runner-version { margin-inline-start: 0; }
    @media (max-width: 760px) {
      .account-controls span { max-width: 25vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    }
    #chat { width: min(820px, calc(100% - 24px)); max-height: 90dvh; }
    #chat .chat-log { max-height: min(42vh, 450px); min-height: 120px; }
    #setup-dialog .device-onboarding { border: 0; margin: 0; }
    #setup-dialog .device-onboarding .panel-heading { border: 0; }
    #runner-version:not(:empty) { font-size: .82em; margin-inline-start: .45em; }
    .fleet-attention { color: #48351e; overflow-wrap: anywhere; }
    .fleet-connection-guide { display: grid; gap: 4px; width: 100%; }
    .fleet-connection-guide p { margin: 0; }
    .fleet-connection-guide p:empty { display: none; }
    .connection-next { font-size: 13px; font-weight: 550; line-height: 1.5; color: var(--ink); }
    .connection-actions { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 14px; }
    .connection-actions .text-button { min-height: 26px; }
    .connection-actions .text-button + .text-button { color: var(--secondary); font-weight: 500; }
    .connection-report { position: relative; justify-self: end; padding: 0; border: 0; color: var(--muted); }
    .detail-trigger { list-style: none; cursor: pointer; display: grid; place-items: center;
      width: 32px; height: 32px; border-radius: var(--control-radius); }
    .detail-trigger::-webkit-details-marker { display: none; }
    .detail-trigger::after { content: '!'; display: grid; place-items: center; width: 17px; height: 17px; border: 1.5px solid currentColor; border-radius: 50%; font: 650 12px/1 system-ui,sans-serif; }
    .fleet-device[data-attention] .detail-trigger { color: #925b18; }
    .detail-trigger:hover, details[open] > .detail-trigger, .detail-trigger:focus-visible {
      color: var(--accent-deep); background: var(--accent-wash); }
    .connection-report-body { position: absolute; z-index: 2; inset-block-start: 100%; inset-inline-end: 0;
      width: min(340px, calc(100vw - 48px)); max-height: min(400px, 62dvh, var(--report-room, 100dvh));
      overflow-y: auto; overscroll-behavior: contain; display: grid; gap: 12px; padding: 16px; color: var(--ink);
      overflow-wrap: anywhere; background: var(--surface); border: 1px solid var(--border);
      border-radius: 10px; box-shadow: 0 6px 18px #211a1214; font-size: 12px; line-height: 1.55; }
    :is(.connection-report, .step-observations)[data-above] .connection-report-body { inset-block: auto 100%; }
    .connection-report-body h4 { margin: 0; font-size: 14px; line-height: 1.4; }
    .connection-report-body dl { grid-template-columns: 5em minmax(0,1fr); gap: 6px 12px; }
    .connection-report-body dt { color: var(--muted); }
    .connection-report-body .identifier { font: 11px/1.55 var(--mono); }
    .connection-history { display: grid; gap: 5px; padding-block-start: 10px; border-top: 1px solid var(--line); }
    .connection-history ol { margin: 0; padding-inline-start: 1.6em; }
    .connection-history li + li { margin-block-start: 5px; }
    .device-extra { display: grid; gap: 4px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
    .device-extra .text-button { justify-self: start; min-height: 26px; }
    .connection-history .text-button { justify-self: start; min-height: 24px; }
    @container (max-width: 590px) {
      .device-columns { display: none; }
      .fleet-device { grid-template-columns: minmax(0,1fr) 34px; gap: 4px 8px; padding-inline: 12px; }
      .connection-report { grid-column: 2; grid-row: 1; }
      .fleet-task, .fleet-next { grid-column: 1 / -1; }
      .fleet-task:empty, .fleet-next:empty { display: none; }
      .step-observations .connection-report-body { inset-inline: 0 auto; max-width: 100%; }
      .connection-report > summary { width: 36px; height: 36px; }
    }
    @media (pointer: coarse) { .detail-trigger, .connection-report > .detail-trigger { width: 44px; height: 44px; } }
    .fleet-attention h4, .fleet-attention p { margin: 0; }
    .fleet-attention p, .fleet-attention .toolbar { margin-top: 4px; }
    .fleet-attention .text-button { min-height: 32px; }
    .report-document { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.6; }
    #batch-page .event-list > li { padding: 8px 0; border-bottom: 1px solid var(--line); }
    #batch-page .event-list details { margin-top: 6px; }
    #batch-page .panel-heading { flex-wrap: wrap; }
    .batch-family { margin-block: 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
    #regression-fields { padding: 0; border: 0; min-width: 0; }
    @media (max-width: 640px) { .page-toolbar .stamp { display: none; } }
    #workbench .page-heading { margin-bottom: 20px; }
    #workbench .fleet-head { flex-wrap: wrap; gap: 6px 12px; padding: 12px 16px; }
    #workbench .fleet-history .fleet-counts { grid-template-columns: repeat(2,minmax(0,1fr)); }
    @media (max-width: 1000px) {
      #workbench { grid-template-columns: minmax(0,1fr); }
      .app-header { border: 0; border-bottom: 1px solid var(--border); }
      .app-bar { position: static; display: grid; grid-template-columns: minmax(0,1fr) auto auto; grid-template-areas: "brand menu account" "nav nav nav"; align-items: center; height: auto; min-height: 54px; padding: 6px 16px; gap: 0 10px; }
      .app-bar .brand { grid-area: brand; }
      .menu-toggle { grid-area: menu; display: inline-flex; align-items: center; min-height: 40px; padding: 0 10px; background: transparent; border: 1px solid var(--border); border-radius: var(--control-radius); color: var(--ink); cursor: pointer; }
      .app-nav { grid-area: nav; display: none; }
      .menu-toggle[aria-expanded="true"] + .app-nav { display: grid; max-height: 66dvh; overflow-y: auto; margin: 6px 0 2px; padding: 8px 2px; border-top: 1px solid var(--border); }
      .account-controls { grid-area: account; margin: 0; padding: 0; border: 0; }
    }
    @media (max-width: 760px) {
      .fleet-ratios > div:nth-child(odd) { border: 0; padding-inline-start: 0; }
      #workbench .page-toolbar { width: auto; }
    }
  </style>
</head>
<body>
  <!-- Visual direction applied with Unslop by Damir Sokolovsky (@heydamir), CC BY 4.0. -->
  <main id="session-check" class="login-view session-check">
    <p role="status">正在检查登录状态…</p>
  </main>
  <main id="login-view" class="login-view" aria-labelledby="login-title" hidden>
    <div class="login-card">
      <img width="44" height="44" alt="" src="${brandLogo}">
      <h1 id="login-title">登录花火Harness</h1>
      <a id="feishu-login" class="button primary" href="/api/harness/v1/session/feishu/start" hidden>通过花火统一登录进入</a>
      <a id="sso-switch" class="text-button" hidden>切换统一登录账号</a>
      <form id="login-form" method="post" hidden>
        <fieldset id="login-fields" class="login-fields">
          <label for="login-username">用户名
            <input id="login-username" name="username" value="admin" autocomplete="username" autocapitalize="none" spellcheck="false" required>
          </label>
          <label for="login-password">密码
            <input id="login-password" name="password" type="password" autocomplete="current-password" aria-describedby="login-note" required>
          </label>
          <button id="login-button" class="button primary" type="submit">登录</button>
        </fieldset>
      </form>
      <p id="login-note" class="notice error" role="alert"></p>
    </div>
  </main>
  <div id="workbench" hidden>
  <header class="app-header">
    <div class="app-bar">
      <a class="brand" href="#overview" aria-label="花火Harness 首页"><img width="36" height="36" alt="" src="${brandLogo}"><span class="brand-name">花火平台<small>Harness</small></span></a>
      <button type="button" id="platform-menu-toggle" class="menu-toggle" aria-expanded="false" aria-controls="platform-menu">菜单</button>
      <nav id="platform-menu" class="app-nav" aria-label="平台导航">
        <div class="nav-section" role="group" aria-labelledby="nav-tests">
          <small id="nav-tests">App 测试</small>
          <a href="#overview">运行总览</a>
          <a href="#batches">批次与报告</a>
          <a href="#analysis">设备分析</a>
          <a id="apk-library-open" href="#versions" hidden>App 版本库</a>
        </div>
        <div class="nav-section" role="group" aria-labelledby="nav-dev">
          <small id="nav-dev">研发协作</small>
          <a id="dev-open" href="#dev" hidden>研发任务</a>
        </div>
        <div id="releases-open" class="nav-section" role="group" aria-labelledby="nav-releases" hidden>
          <small id="nav-releases">发布管理</small>
          <a href="#releases/versions">版本管理</a>
          <a href="#releases/merges">主线合并</a>
          <a href="#releases/history">操作记录</a>
        </div>
      </nav>
      <div class="account-controls"><span id="signed-in-name"></span><button id="disconnect" type="button">退出登录</button></div>
    </div>
  </header>
  <main>
    <div class="workspace-bar"><span>花火平台　/　<span id="workspace-section">App 测试</span></span>
      <div class="toolbar"><span id="refresh-time" class="stamp" hidden></span>
        <button id="refresh" class="icon-button" type="button" aria-label="刷新后台数据" title="刷新" disabled>↻</button></div>
    </div>
    <div class="page-heading">
      <div><a id="back-overview" class="back-overview" href="#overview" hidden>返回总览</a>
        <h1 id="page-title" tabindex="-1">App 自动化测试</h1></div>
      <div class="toolbar page-toolbar">
        <button id="new-run-link" class="button primary" type="button" aria-haspopup="dialog" hidden><span aria-hidden="true">＋&nbsp;</span>发起测试</button>
      </div>
    </div>
    ${releasePanel}
    ${devPanel}
    <p id="access-note" class="notice" role="status" hidden></p>
    <section class="overview" id="overview" data-view-panel aria-labelledby="page-title">
      <dl class="fleet-ratios" aria-label="实时设备使用情况">
        <div title="在线 / 已登记 Runner"><dt>在线 Runner</dt><dd id="ratio-runners">—</dd><span class="sr-only">占已登记 Runner</span></div>
        <div title="在线 / 已识别真机"><dt>在线设备</dt><dd id="ratio-online">—</dd><span class="sr-only">占已识别真机</span></div>
        <div title="可领任务 / 在线设备"><dt>空闲设备</dt><dd id="ratio-idle">—</dd><span class="sr-only">占在线设备</span></div>
        <div title="含等待人工的测试 / 在线设备"><dt>测试中设备</dt><dd id="ratio-testing">—</dd><span class="sr-only">含等待人工，占在线设备</span></div>
      </dl>
      <div class="fleet-layout">
        <section class="panel" aria-labelledby="overview-fleet-title">
          <div class="fleet-head"><div class="fleet-title"><h2 id="overview-fleet-title" tabindex="-1">Runner 与设备</h2>
              <button id="attention-filter" class="filter-chip" type="button" aria-pressed="false" aria-controls="overview-runners" hidden></button>
              <button id="clear-platform" class="filter-chip" type="button" aria-controls="overview-runners" hidden></button>
            </div>
            <div class="device-filter">
              <div id="node-filter-wrap" class="fleet-filters" hidden><label class="sr-only" for="device-node-filter">按 Runner 筛选</label>
                <select id="device-node-filter"><option value="">全部节点</option></select></div>
              <button id="setup-open" type="button" class="text-button" aria-haspopup="dialog">接入与更新<span id="runner-version"></span> ↗</button>
              <a id="desktop-local-settings" class="text-button" href="huahuo-runner-local://settings" hidden>本机设置与配对</a>
            </div>
          </div>
          <span id="fleet-filter-result" class="sr-only" role="status"></span>
          <p id="device-note" class="notice device-message" role="status" hidden></p>
          <div id="overview-runners"></div>
          <section id="pending-connections" class="pending-connections" aria-labelledby="pending-connections-title" hidden>
            <h3 id="pending-connections-title">待识别连接</h3><ul id="pending-connection-rows"></ul>
          </section>
          <p class="empty" id="overview-runner-empty">正在读取 Runner…</p>
        </section>
        <aside class="overview-side" aria-label="测试统计与报告">
          <section class="panel fleet-history" aria-labelledby="overview-history-title">
            <div class="fleet-head"><h2 id="overview-history-title">累计执行</h2></div>
            <dl class="fleet-counts">
              <div><dt>通过用例</dt><dd id="overview-passed">—</dd></div>
              <div><dt>失败用例</dt><dd id="overview-failed">—</dd></div>
            </dl>
            <div class="overview-track" aria-hidden="true"><span id="passed-bar"></span><span id="failed-bar"></span></div>
            <dl class="history-metrics">
              <div><dt>结果未能核实</dt><dd id="overview-inconclusive">—</dd></div>
              <div><dt>执行受阻</dt><dd id="overview-blocked">—</dd></div>
              <div><dt>执行耗时</dt><dd id="overview-duration">—</dd></div>
              <div><dt>人工介入</dt><dd id="overview-human">—</dd></div>
            </dl>
            <details class="history-details"><summary class="detail-trigger" aria-label="更多执行统计" title="更多执行统计"></summary>
              <p id="overview-timed-runs"></p><p id="overview-human-wait"></p>
              <dl id="overview-ranks" class="fleet-ranks" hidden></dl><p id="overview-other" class="fleet-other"></p>
            </details>
          </section>
          <section class="panel" aria-labelledby="distribution-title">
            <div class="fleet-head"><h2 id="distribution-title">设备分布</h2><a class="text-button" href="#analysis">设备分析 ↗</a></div>
            <div class="overview-track" title="各平台占已识别真机的比例" aria-hidden="true"><span id="android-bar" class="android-fill"></span><span id="ios-bar" class="ios-fill"></span></div>
            <div class="distribution-rows">
              <div class="distribution-labels"><span>平台</span><span>在线 / 总数</span></div>
              <button type="button" class="distribution-row" data-platform="android" aria-pressed="false" aria-controls="overview-runners" disabled><span class="legend"><i class="android-fill" aria-hidden="true"></i>Android</span><strong>—</strong></button>
              <button type="button" class="distribution-row" data-platform="ios" aria-pressed="false" aria-controls="overview-runners" disabled><span class="legend"><i class="ios-fill" aria-hidden="true"></i><span id="ios-family-label">iPhone</span></span><strong>—</strong></button>
            </div>
          </section>
        </aside>
      </div>
    </section>
    <section class="analysis" id="analysis" data-view-panel aria-labelledby="page-title" hidden>
      <section class="panel platform-mix" aria-labelledby="mix-title">
        <div><h2 id="mix-title">参与测试的真机</h2><p class="mix-total"><strong id="mix-count">—</strong> 台</p></div>
        <div class="mix-chart">
          <div class="mix-labels"><span id="mix-android">Android —</span><span id="mix-ios">iOS —</span></div>
          <div class="mix-track" aria-hidden="true"><i id="mix-android-bar"></i><i id="mix-ios-bar"></i></div>
          <p class="fleet-subtitle">按实际领取过用例的设备码去重</p>
        </div>
      </section>
      <section class="panel" aria-labelledby="device-outcomes-title">
        <div class="fleet-head"><div><h2 id="device-outcomes-title">各设备执行结果</h2>
          <p class="fleet-subtitle">通过率和失败率只统计已判定通过或失败的用例。次数为每台设备的实际执行次数。</p></div></div>
        <div class="table-scroll" id="analysis-list" hidden><table class="analysis-table">
          <thead><tr><th scope="col">设备</th><th scope="col">参与次数</th><th scope="col">通过率</th><th scope="col">失败率</th><th scope="col">其他结果</th></tr></thead>
          <tbody id="analysis-rows"></tbody>
        </table></div>
        <p class="empty" id="analysis-empty">正在读取执行记录…</p>
      </section>
    </section>
    <dialog class="chat" id="chat" aria-labelledby="chat-title">
      <div class="panel-heading">
        <h2 id="chat-title">发起测试</h2>
        <div class="toolbar"><button id="chat-new" type="button" class="text-button" disabled>新建对话</button>
        <button id="chat-close" type="button" class="button">关闭</button></div>
      </div>
      <div id="chat-log" class="chat-log" role="region" aria-label="对话记录" tabindex="0">
        <div class="chat-empty"><h3>想测什么？</h3><p>可以描述测试目标，也可以批量导入带分支的 Markdown 用例。</p></div>
      </div>
      <p id="chat-progress" class="sr-only" role="status"></p>
      <form id="chat-form" class="chat-composer">
        <div id="chat-next-step" class="chat-next-step" hidden>
          <p id="chat-next-message" class="chat-message" role="status"></p>
          <button id="chat-confirm-draft" type="button" class="button primary chat-confirm" hidden>确认执行</button>
          <button id="chat-view-batch" type="button" class="button primary" hidden>查看批次</button>
        </div>
        <fieldset id="chat-fields" disabled>
          <label class="sr-only" for="chat-text">测试要求</label>
          <textarea id="chat-text" rows="2" maxlength="${maxChatCaseDocumentChars + 2_000}" placeholder="描述想测的流程，以及看到什么算通过。也可以上传 Markdown 用例。"></textarea>
          <details class="chat-build">
            <summary>怎样写分支、页面检查和人工步骤？</summary>
            <p>可以写「帮我找到历史记录，确认能看到录音列表」。若你要验证一次实际操作，也把那次操作写出来。上传单条页面检查用例时，可以在发送框写「执行附件，路线由你现场决定」。草稿会标明哪一步允许 Runner 看当前页签找路。</p>
            <p>${branchInstructions}</p><pre>${branchExample}</pre>
            <p><a download="分支用例示例.md" href="data:text/markdown;charset=utf-8,${encodeURIComponent(authoringExample)}">下载批量用例示例（.md）</a></p>
            <p>只需打开页面时，可以写「仅打开页面『《隐私政策》』，检查『无限花火隐私政策』可见」。如果某步明确要测试员操作，请写清要做什么、怎样算完成。其他步骤按正常操作顺序写，Runner 会根据现场决定何时请人。</p>
            <p>只关心最终状态时，可在用例中按下例写明页面和结果。请把示例 ID 换成测试应用的实际控件 ID。Runner 会核对等待前后的变化，无法确认时会暂停。</p>
            <pre>等待人工「核对测试用户」直到出现「账号已核对」（id: verified_user）
只验结果：在「资料页」（id: screen_profile），若已显示「头像已保存」（id: avatar_saved）就继续，原操作为点击「保存头像」（id: save_avatar）</pre>
          </details>
          <ul id="chat-files" class="chat-attachments" aria-label="待上传附件" hidden></ul>
          <input id="chat-file-input" type="file" multiple hidden>
          <details id="chat-build" class="chat-build">
            <summary id="chat-build-summary">测试版本</summary>
            <div class="fields">
${buildVersionFields('chat')}
            </div>
          </details>
          <div class="chat-controls">
            <button id="chat-attach" type="button" class="button" aria-describedby="chat-upload-help">添加附件</button>
            <button id="chat-copy-prompt" type="button" class="button">复制用例生成提示词</button>
            <label class="sr-only" for="chat-device">对话执行设备</label>
            <select id="chat-device"><option value="">自动选择设备</option></select>
            <button id="chat-send" type="submit" class="button primary send">发送</button>
          </div>
          <textarea id="chat-authoring-prompt" aria-label="用例生成提示词" rows="5" readonly hidden>你负责把我的测试意图和素材变成花火 Harness 可执行的用例。我会把你最终给出的整段 Markdown 直接粘贴到「发起测试」。收集证据、设计覆盖、生成、编译和修正都由你完成。执行沿用我在后台选择的设备与版本，由我确认下发。

先判断这次要验证的业务承诺。根据需求推导用户旅程、会改变结果的起点、关键操作和手机上能观察到的成功或失败。已有明确目标时保留它的深度。需求宽泛时，先验证主流程，再根据产品规则和风险选择有意义的分支、边界、异常、中断恢复、重复操作或跨页面状态。为每个入选场景说得清“哪种缺陷会被发现”。相同结果可合并，互斥起点若都必须覆盖就分别设计用例。每条用例能独立判定，一条旅程可含多次操作和多个中间断言。

自己找能解决问题的依据。沿用已确认的文字和人工分工。使用我给的需求、设计、截图、缺陷、文档、代码或提交；没有链接也先检查工作区和已有本地项目。先用包名或 Bundle ID 核对目标 App。给了分支、PR 或 commit 时用现有只读权限核实版本。查相关路由、进入条件、页面组件、无障碍标签、控件 ID、固定文案和相关 API。产品规则决定预期，代码和截图帮助定位。区分源码推断与真机观察，保留实际 commit 和文件路径。Flutter ValueKey 等测试标识须有原生映射证据才能作真机 ID。某份材料读不到，继续用已有材料验证可以成立的目标。

由执行端处理现场。通常由 Runner 操作和核验，复合 Agent 根据现场证据处理加载、可复用状态、可恢复偏差和路径选择。我点名由我做的动作必须保留。凭证、验证码、实体硬件等确需本人时，把这一次交接和交回 Runner 的标志写清。不要因为入口尚未确定就默认让我操作，也不要提前安排人在每个节点确认。运行时出现意外弹窗或证据不足，由执行端先观察、复核、在授权范围内恢复，确需协助时只反馈眼下那一步，恢复后继续检查。不得靠改判预期、跳过关键动作或重复提交来凑通过。涉及账号或业务数据变化时，按本次目标确定测试对象、授权范围及操作后可见变化。

编写用例时，每个业务目标使用独立的二级标题，例如“## HH-APP-001 · 打开搜索页”。编号唯一。在标题内按准备、操作、结果的业务顺序写，一行一个可执行动作。把准备表达为可见检查或已约定的人工步骤。只在起点影响结论时检查起点；若可复用准备，可写“起点处理：若已在「真实目的页标志」，跳过准备步骤”。测试本次操作必须能区分操作前后。点击指定控件后紧跟其可观察结果；结果页有多个条件时逐项检查。把最后一项写为“通过条件：检查「真实标志」可见。”。通过证据应该是目的页独有内容、已选状态、列表项、字段回读或具体业务结果。

用目标版本认可的动作表达。准确文字可用“点击「搜索」。”“检查「搜索历史」可见。”或“等待「搜索历史」。”。有真机 ID 时可用“点击 accessibility id=实际标识”或“断言文本 id=实际标识 => 预期值”。普通输入要给字段、测试值和可回读的完整结果。本人操作可写“等待人工「具体操作」直到显示「唯一标志」。”。手机验证码登录的提示以“在手机上完成验证码登录”开头，把实际界面的手机号、取码、填码和验证登录动作放进一次交接。验证码只在手机上使用。交回 Runner 后继续执行后续动作和断言。核对本次实际人工操作时，检查编译出的 verifyAction 或能证明本次变化的起点和终点证据。

以下是三种写法的语法示例，只按实际目标选用，全部替换为素材里的控件和预期。

${linearExample}

${branchExample}

## HH-APP-003 · 准备已配对的测试硬件
1. 等待人工「按下测试硬件的配对键」直到显示「硬件已连接」。
通过条件：检查「硬件已连接」可见。

${branchInstructions}

若目标允许 Runner 自行寻找页面，只指定按顺序必须到达的目的页和到达后的检查，把中间入口留给现场。使用当前 Harness 支持的现场选路范围：对单条只读页面检查，把“执行以下用例，路线由你现场决定。”作为可粘贴正文的第一行，上传附件时使用“执行附件，路线由你现场决定”。涉及指定点击、输入、提交或多条用例时，保留业务操作和断言，普通正文从标题开始即可。已限定只检查当前页时尊重该范围。

交付前由你使用本地 Harness 的真实入口预检最终原文。在 huahuo-harness 仓库运行 node scripts/verify-harness-cases.mjs CASE.md --platform both --input both --expect HH-APP-001,HH-APP-002 --message '执行附件'。换成实际文件绝对路径、目标平台、完整的预期编号清单和发送语。若本地版本没有此脚本，复用该版本的 HarnessChat 入口和内存测试环境做等价检查。关闭云端模型，分别模拟直接粘贴原文和上传文件，不派发真机任务。平台步骤不同时分别生成、校验并在文件名标明平台。

核对每条草稿都可执行，且编译出的目标、动作顺序、分支、现场选路、人工交接和每项断言与原需求逐项一致。仅仅能解析或批次里有一条可运行都不够。发现问题自行补依据、修正和重验，技术细节不交给我反复回答。用现有证据无法确定业务结论或确实缺少授权、工具能力时，在正文外简要列出受影响的目标和缺口，并交付可独立验证的部分。无法实际预检时如实标明。

最终回复先给我一段能整体复制的用例正文，代码块内只放刚刚预检的 Markdown 原文。另将同一文本保存为工作区的 .md 文件。文件路径、覆盖说明、证据路径及 commit、预检结果和必要的现场配合放在复制区外。由你完成预检，我只需粘贴正文并确认执行。

本次想测：
参考素材（可选）：
GitHub 分支、PR 或 commit 链接（可选）：
相关 API 文档链接或仓库内路径（可选）：</textarea>
          <p id="chat-upload-help" class="sr-only">最多 4 个用例文件，每个不超过 3 MB，合计不超过 8 MB。可另选一个本轮测试用的 Android APK。</p>
        </fieldset>
        <p id="chat-note" class="notice" role="status">连接控制台后开始对话。</p>
      </form>
    </dialog>
    <section class="panel" id="batches" data-view-panel aria-labelledby="batches-title" hidden>
      <div class="panel-heading"><h2 id="batches-title">全部批次</h2><span id="batch-count" class="panel-count"></span></div>
      <div class="batch-filters" role="search" aria-label="查询批次">
        <label class="sr-only" for="batch-query">批次名称或编号</label>
        <input id="batch-query" maxlength="256" type="search" placeholder="搜索批次名称或编号" maxlength="128" autocomplete="off">
        <label class="sr-only" for="batch-status">批次状态</label>
        <select id="batch-status"><option value="">全部状态</option><option value="queued">排队中</option><option value="running">执行中</option>
          <option value="needs-review">需人工复核</option><option value="completed">已结束</option></select>
      </div>
      <div class="table-scroll" id="batch-list" role="region" aria-label="批次列表" tabindex="0" hidden>
        <table>
          <thead><tr><th scope="col">批次 / 设备</th><th scope="col">进度</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody id="batch-rows"></tbody>
        </table>
      </div>
      <p id="batch-empty" class="empty">正在读取批次…</p>
      <nav id="batch-pagination" class="batch-pagination" aria-label="批次分页" hidden>
        <span id="batch-range" aria-live="polite"></span>
        <button id="batch-previous" type="button" class="button">上一页</button>
        <button id="batch-next" type="button" class="button">下一页</button>
      </nav>
    </section>
    <section class="panel" id="batch-page" data-view-panel aria-labelledby="batch-page-title" hidden>
      <div class="panel-heading"><div><a href="#batches" class="text-button">‹ 全部批次</a><h2 id="batch-page-title"></h2>
        <p id="batch-page-id" class="subline identifier"></p></div><div class="toolbar" id="batch-page-actions"></div></div>
      <div class="dialog-content"><p id="batch-page-note" class="notice" role="status" hidden></p><div id="batch-page-data"></div></div>
    </section>
    <section class="panel" id="versions" data-view-panel aria-labelledby="apk-library-title" hidden>
      <div class="panel-heading"><h2 id="apk-library-title">Android APK 版本库</h2></div>
      <div class="dialog-content"><form id="publish-apk" class="toolbar">
        <label>发布 APK <input type="file" id="library-file" accept=".apk" required></label>
        <button class="button primary" type="submit">上传版本</button>
        <button class="button" id="library-prompt" type="button">复制 Codex 发布指令</button></form>
        <p id="library-note" class="notice" role="status" hidden></p><ul id="library-list"></ul>
      </div>
    </section>
    <dialog id="runner-enrollment" aria-labelledby="runner-enrollment-title">
      <div class="dialog-heading"><h2 id="runner-enrollment-title">绑定 Mac Runner</h2>
        <button id="runner-enrollment-close" class="button" type="button" autofocus>关闭</button></div>
      <div class="dialog-content">
        <dl id="runner-enrollment-details" hidden><dt>Mac 名称</dt><dd id="runner-enrollment-name"></dd>
          <dt>请求号</dt><dd id="runner-enrollment-code" class="identifier"></dd></dl>
        <p id="runner-enrollment-note" class="notice" role="status"></p>
        <button id="runner-enrollment-approve" class="button primary" type="button" hidden disabled>确认绑定</button>
      </div>
    </dialog>
    <dialog id="setup-dialog" aria-labelledby="setup-title">
      <div class="dialog-heading"><h2 id="setup-title">Runner 接入与更新</h2><button id="setup-close" type="button" class="button">关闭</button></div>
${firstSetupHtml}
${deviceOnboardingHtml}
    </dialog>
    <section class="panel handoff-panel" id="handoff" data-view-panel aria-labelledby="page-title" hidden>
      <p id="handoff-note" class="notice" role="status" hidden></p>
      <div id="handoff-requests"></div>
    </section>
    <dialog id="regression-dialog" aria-labelledby="regression-title">
      <div class="dialog-heading"><div><h2 id="regression-title">回归测试</h2><p id="regression-source" class="subline"></p></div>
        <button type="button" id="regression-close" class="button">关闭</button></div>
      <form id="regression-form" class="dialog-content">
        <fieldset id="regression-fields" disabled><div class="fields">
          <input id="platform" type="hidden">
          <label class="wide" for="device">执行设备<select id="device" required><option value="">选择一台真机</option></select></label>
${buildVersionFields('batch')}
          <label class="wide" id="batch-apk-field" for="batch-apk" hidden>测试 APK
            <input id="batch-apk" type="file" accept=".apk,application/vnd.android.package-archive" disabled></label>
        </div>
        <button id="regression-submit" class="button primary dispatch-button" type="submit">创建并执行回归</button></fieldset>
        <p id="regression-note" class="notice" role="status" hidden></p>
      </form>
    </dialog>
  </main>
  ${flowDialogHtml}
  <dialog id="run-dialog" aria-labelledby="run-dialog-title">
    <div class="dialog-heading">
      <div><h2 id="run-dialog-title">任务详情</h2><p id="run-dialog-id" class="subline identifier"></p></div>
      <div class="toolbar">
        <button id="run-dialog-refresh" type="button" class="button">刷新详情</button>
        <button id="run-dialog-close" type="button" class="button" autofocus>关闭</button>
      </div>
    </div>
    <div class="dialog-content">
      <p id="run-dialog-note" class="notice" role="status"></p>
      <div id="run-dialog-data"></div>
    </div>
  </dialog>
  </div>
  <script>
    'use strict';

    const byId = (id) => document.getElementById(id);
    const loginNote = byId('login-note');
    const apiPrefix = '/api/harness/v1';
    const xctest74 = ${JSON.stringify(xctest74Help)};
    const failureGuidance = ${JSON.stringify(failureGuidance)};
    const xctest74Message = new RegExp(${JSON.stringify(xctest74Message.source)}, 'i');
    const retried74Preparations = new Map();
    const statuses = {
      ready: ['就绪', 'good'], busy: ['使用中', 'active'], unverified: ['待验证', 'warning'],
      checking: ['正在检查', 'active'], preparing: ['正在检查', 'active'],
      'preparation-queued': ['等待执行器准备', 'active'],
      unauthorized: ['未授权', 'warning'], blocked: ['受阻', 'warning'], online: ['在线', 'good'], offline: ['离线', ''],
      draft: ['用例草稿', ''], queued: ['排队中', ''], running: ['执行中', 'active'], completed: ['已结束', ''],
      interrupted: ['已中断', 'warning'], passed: ['通过', 'good'], failed: ['失败', 'danger'],
      'build-preparation-interrupted': ['安装准备中断', 'warning'],
      'install-confirmation-timeout': ['安装确认超时', 'warning'], 'install-cancelled': ['安装已取消', 'warning'], 'execution-blocked': ['执行受阻', 'warning'],
      inconclusive: ['已结束 · 结果未能核实', ''], unmapped: ['未执行 · 未映射', ''],
      'needs-review': ['需人工复核', 'warning'], 'needs-input': ['需要补充信息', 'warning'],
      'screen-off': ['已息屏', 'warning'], 'after-unlock': ['正在检查', 'active'],
      'test-connection-failed': ['测试连接待恢复', 'warning'],
      'lock-unknown': ['锁屏状态未知', 'warning'],
      locked: ['已锁屏', 'warning'], 'waiting-human': ['等待人工', 'warning'], planning: ['整理中', 'active'], skipped: ['已跳过', '']
    };
    const eventKinds = { started: '开始', step: '步骤', recovery: '恢复', warning: '提示', preparation: '版本准备' };
    function runTags(run) {
      const tags = [];
      const result = run.result;
      if (run.status === 'interrupted') tags.push(run.interruptionReason === 'build-preparation-interrupted' ? run.interruptionReason : 'interrupted');
      if (result?.verdict === 'needs-review') {
        if (!run.reviewPending) tags.push('inconclusive');
      } else if (result?.verdict === 'blocked') {
        tags.push(result.preparationIssue || 'execution-blocked');
      } else if (result) tags.push(result.verdict);
      if (run.reviewPending) tags.push('needs-review');
      if (!tags.length) tags.push(run.status);
      return tags.map(tag);
    }
    function resultMessage(run, diagnosis = run.diagnosis) {
      if (diagnosis) return '当时记录 · ' + run.result.message;
      return run.result.verdict === 'needs-review' && !run.reviewPending
        ? '当时的执行记录 · ' + run.result.message : run.result.message;
    }
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    });
    const state = { authenticated: false, nodes: [], devices: [], pendingConnections: [], totals: null, deviceStats: [], deviceNode: '', batches: [], runs: [], preparingDevices: new Set(), retryingConnections: new Set(), hasSnapshot: false, refreshInFlight: false, session: 0, detail: null, detailRequest: 0 };
    const returnStorageKey = 'huahuo.harness.sso-return';
    const loginResult = new URLSearchParams(location.search).get('sso') ||
      (new URLSearchParams(location.search).get('feishu') === 'failed' ? 'failed' : '');
    function rememberLoginPage() {
      const page = new URL(location.href);
      page.searchParams.delete('sso');
      page.searchParams.delete('feishu');
      try { sessionStorage.setItem(returnStorageKey, page.search + page.hash); } catch {}
    }
    if (['ok', 'failed', 'denied', 'unavailable', 'limited'].includes(loginResult)) {
      let suffix = '';
      try { suffix = sessionStorage.getItem(returnStorageKey) || ''; sessionStorage.removeItem(returnStorageKey); } catch {}
      // Restore only the query and fragment in this tab. The destination is always our /admin.
      const page = new URL(location.href);
      page.searchParams.delete('sso');
      page.searchParams.delete('feishu');
      if (/^[?#]/.test(suffix) && suffix.length <= 2048) {
        const saved = new URL('/admin' + suffix, location.origin);
        page.search = saved.search;
        page.hash = saved.hash;
      }
      if (loginResult !== 'ok') page.searchParams.set('sso', loginResult);
      history.replaceState(null, '', page.href);
    }
    const requestedDesktopNode = new URLSearchParams(location.search).get('desktopNode') || '';
    const desktopNode = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestedDesktopNode) ? requestedDesktopNode : '';
    const handoffs = { link: new URLSearchParams(location.search).get('handoff'), requests: [], notes: new Map(), errors: new Map(), recheckTurns: new Map(), sending: new Set(), loaded: false, loading: false, version: 0 };
    const fieldThread = { data: null, loading: false, posting: false, retry: null };
    const dialog = byId('run-dialog');
    let regression = null;
    let nextReleaseCheck = 0;
    const chat = { id: savedConversationId(), files: [], apk: null, messages: [], sending: false, pending: null, pendingConfirmations: new Map(), inFlight: false, revision: 0 };
    const liveChatStatuses = new Set(['planning', 'queued', 'running', 'needs-review']);
    const fileLimit = 3 * 1024 * 1024;
    const attachmentLimit = 8 * 1024 * 1024;
    const apkLimit = 512 * 1024 * 1024;
    const uploadedApks = new WeakMap();

    ${devScript}
    ${releaseScript}
    const pageTitles = { releases: '发布管理', dev: '研发任务', overview: 'App 自动化测试', batches: '批次与报告', versions: 'App 版本库', analysis: '设备分析', handoff: '人工确认' };
    const releasePages = { 'releases/versions': '版本管理', 'releases/merges': '主线合并', 'releases/history': '操作记录' };
    const platformMenu = byId('platform-menu');
    const menuToggle = byId('platform-menu-toggle');
    function closePlatformMenu() {
      menuToggle.setAttribute('aria-expanded', 'false');
    }
    menuToggle.addEventListener('click', () => {
      menuToggle.setAttribute('aria-expanded', String(menuToggle.getAttribute('aria-expanded') !== 'true'));
    });
    platformMenu.addEventListener('click', event => {
      const link = event.target.closest('a');
      if (!link) return;
      closePlatformMenu();
      if (location.hash === link.hash) byId('page-title').focus({ preventScroll: true });
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || menuToggle.getAttribute('aria-expanded') !== 'true') return;
      closePlatformMenu();
      menuToggle.focus();
    });
    const fleetFilter = { platform: '', attention: false };
    const reviewUpdates = new Map();
    const runnerExpansion = new Map();
    const fleetNames = new Intl.Collator('zh-CN', { numeric: true });
    let analysisFingerprint = '';
    let overviewFingerprint = '';
    let activeBatchPage = null;
    let filteredNode = null;
    let nodeRequest = null;
    let deviceEvents = null;
    let deviceRefresh = null;
    let deviceSnapshotRequest = 0;
    let displayedDeviceSnapshot = 0;

    function openChat() {
      if (!state.authenticated || desktopNode) return;
      void loadBuildLibrary('chat');
      if (!byId('chat').open) byId('chat').showModal();
      byId('chat-text').focus();
    }
    async function checkRunnerRelease(force = false) {
      if (!state.authenticated || (!force && Date.now() < nextReleaseCheck)) return;
      nextReleaseCheck = Date.now() + 60000;
      const session = state.session;
      const metadata = await Promise.allSettled(['arm64', 'amd64'].map(releaseForMac));
      if (session !== state.session) return;
      const versions = new Set(metadata.flatMap((item) => item.status === 'fulfilled' && item.value ? [item.value.version] : []));
      const published = metadata.filter((item) => item.status === 'fulfilled' && item.value);
      byId('runner-version').textContent = published.length === 2 && versions.size === 1 ? 'v' + [...versions][0]
        : published.length ? '按芯片查看' : '';
    }
    byId('setup-open').addEventListener('click', () => { byId('setup-dialog').showModal(); void checkRunnerRelease(true); });
    byId('setup-close').addEventListener('click', () => byId('setup-dialog').close());
    byId('new-run-link').addEventListener('click', openChat);
    byId('chat-close').addEventListener('click', () => byId('chat').close());
    function showPage(moveFocus = false) {
      if (byId('workbench').hidden) return;
      let key = location.hash.slice(1);
      closePlatformMenu();
      if (key === 'releases' || key.startsWith('releases/')) {
        if (byId('releases-open').hidden) key = 'overview';
        else if (!Object.hasOwn(releasePages, key)) key = 'releases/versions';
        if (location.hash !== '#' + key) history.replaceState(null, '', location.pathname + location.search + '#' + key);
      }
      const releaseRoute = Object.hasOwn(releasePages, key) ? key : null;
      if (releaseRoute) key = 'releases';
      if ((key === 'dev' || key.startsWith('dev/')) && byId('dev-open').hidden) {
        key = 'overview';
        history.replaceState(null, '', location.pathname + location.search + '#overview');
      }
      if (key === 'versions' && desktopNode) { key = 'overview'; history.replaceState(null, '', location.pathname + location.search + '#overview'); }
      if (key === 'runs' || (key === 'handoff' && !handoffs.link)) {
        key = handoffs.link ? 'handoff' : 'overview';
        history.replaceState(null, '', location.pathname + location.search + '#' + key);
      }
      const match = /^batches\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(\/report)?$/.exec(key);
      const devMatch = !byId('dev-open').hidden && /^dev(?:\/([a-f0-9-]{36}))?$/.exec(key);
      if (devMatch) key = 'dev';
      const current = match ? 'batch-page' : Object.hasOwn(pageTitles, key) ? key : 'overview';
      const legacyChat = ['chat', 'dispatch'].includes(key) && !desktopNode;
      if (legacyChat || key === 'devices') history.replaceState(null, '', location.pathname + location.search + '#overview');
      for (const panel of document.querySelectorAll('[data-view-panel]')) panel.hidden = panel.id !== current;
      byId('back-overview').hidden = !['analysis', 'handoff'].includes(current);
      const navKey = releaseRoute || (match ? 'batches' : current === 'handoff' ? 'overview' : current);
      for (const link of platformMenu.querySelectorAll('a')) {
        if (link.hash === '#' + navKey) {
          link.setAttribute('aria-current', 'page');
          byId('workspace-section').textContent = link.closest('.nav-section').querySelector('small').textContent;
        } else link.removeAttribute('aria-current');
      }
      if (current === 'releases') void releaseView.show();
      else releaseView.clear();
      if (devMatch) void showDevTask(devMatch[1]);
      if (current === 'versions') { note('library-note', ''); void loadBuildLibrary('library'); }
      if (current === 'analysis') renderAnalysis();
      if (current === 'batches') void refreshBatchList();
      if (current === 'handoff') void refreshObservations();
      byId('apk-library-open').hidden = !state.authenticated || Boolean(desktopNode);
      byId('new-run-link').hidden = !state.authenticated || Boolean(desktopNode) || ['dev','releases'].includes(current);
      if (current === 'overview') void refreshFilteredNode();
      const heading = byId('page-title');
      heading.textContent = match ? (match[2] ? '测试报告' : '批次详情') : releaseRoute ? releasePages[releaseRoute] : pageTitles[current];
      document.title = heading.textContent + ' · 花火Harness';
      activeBatchPage = match ? { id: match[1], report: Boolean(match[2]) } : null;
      if (match) void loadBatchPage(true);
      if (moveFocus) {
        window.scrollTo(0, 0);
        heading.focus({ preventScroll: true });
      }
      if (legacyChat) openChat();
    }

    const fleetDuration = ${formatExecutionDuration.toString()};
    const describeHandoff = ${handoffPresentation.toString()};

    function handoffProof(step) {
      if (!step) return 'Runner 核对当前步骤的页面状态后继续。';
      if (step.completionDescription) return step.completionDescription;
      if (step.expectedText) return '目标控件显示「' + step.expectedText + '」。';
      if (step.action === 'tap' && !step.after) return '本步骤只有点击回执，业务结果需要另行核对。';
      const target = step.action === 'tap' || step.action === 'typeText' ? step.after : step.target;
      if (!target) return 'Runner 会核对当前步骤的结果。';
      const { using, value } = target;
      if (using === 'accessibility id') return '页面上出现「' + value + '」。';
      if (using === 'xpath') {
        const focused = /^\(\/\/(?:android\.widget\.EditText|XCUIElementTypeTextField|XCUIElementTypeSecureTextField)\)\[([1-9][0-9]*)\]\[@focused=(?:"true"|'true')\]$/.exec(value);
        if (focused) return '第 ' + focused[1] + ' 个输入框出现光标。';
        const literal = /^\/\/\*\[@(?:text|label)=('[^']+'|"[^"]+")/.exec(value)?.[1];
        if (literal) {
          const shapes = ['//*[@text=' + literal + ' or @content-desc=' + literal + ']',
            '//*[@label=' + literal + ' or @name=' + literal + ' or @value=' + literal + ']'];
          if (shapes.some((x) => value === x || value === x + '[count(' + x + ')=1]')) return '页面上出现「' + literal.slice(1, -1) + '」控件。';
        }
      }
      return '操作完成后，Runner 会重新检查页面。';
    }

    function fieldLink(request, label) {
      const url = new URL(location.href);
      url.searchParams.set('handoff', request.requestId);
      url.hash = 'handoff';
      const link = element('a', label, 'text-button');
      link.href = url.pathname + url.search + url.hash;
      return link;
    }

    function challengeTitle(request) {
      return describeHandoff(request || {}).title;
    }

    function appendHandoffScreenshot(parent, request) {
      if (!request.hasReviewScreenshot) return;
      const link = element('a', '查看复核截图', 'text-button');
      link.href = apiPrefix + '/handoffs/' + encodeURIComponent(request.requestId) + '/screenshot';
      link.target = '_blank';
      link.rel = 'noopener';
      parent.append(link);
    }

    function waitActivity(request) {
      const parts = [];
      if (request.recheckRevision) parts.push('已请求复查 ' + request.recheckRevision + ' 次');
      if (request.lastReminderAt) parts.push('最近提醒 ' + localTime(request.lastReminderAt));
      return parts.join(' · ');
    }

    function renderDeviceAttention(device, extra) {
      const { locked, request, install } = device;
      const box = element('section', undefined, 'fleet-attention');
      box.setAttribute('aria-label', device.name + ' 的当前待办');
      if (install) {
        box.append(element('strong', locked ? '请解锁 ' + device.name + ' 并返回安装页。' : install.instruction));
        box.append(element('p', install.expected + '。核对安装成功后会自动继续。', 'subline'));
        if (install.kind !== 'android-confirmation') {
          box.append(actionButton('查看安装链接', '查看 ' + device.name + ' 本次任务的安装链接', () => openDetail('run', device.runId)));
        }
        return box;
      }
      const replied = request?.reply;
      const presentation = request && describeHandoff(request, device.proof);
      const instruction = locked ? '请解锁 ' + device.name + ' 并回到测试页面。'
        : request?.monitoring ? presentation?.instruction : replied ? (replied.decision === 'blocked' ? '已记录：处理不了。' : replied.decision === 'confirmed' ? '已确认，测试会继续。' : '正在检查手机上的结果。') : presentation?.instruction;
      if (instruction && !locked && !replied && presentation) {
        box.append(element('strong', presentation.title), element('p', instruction));
      } else if (instruction) box.append(element('strong', instruction));
      if (locked) box.append(element('p', '解锁后会重新检查当前步骤。', 'subline'));
      if (!request) return box;
      if (locked) extra.append(element('p', '解锁后，' + request.prompt));
      else if (!replied && request.challenge !== 'manual-verification' && request.challenge !== 'assertion-review') {
        box.append(element('p', device.proof, 'subline'));
      }
      if (device.goal) extra.append(element('p', '正在验证 · ' + device.goal));
      if (request.guidance) extra.append(element('p', request.guidance));
      if (locked && device.proof) extra.append(element('p', '完成条件 · ' + device.proof));
      extra.append(element('p', [device.waitStep || request.stepId, '等待至 ' + localTime(request.expiresAt), waitActivity(request)].filter(Boolean).join(' · '), 'subline'));
      const evidence = locked || replied ? extra : box;
      const evidenceLinks = element('div', undefined, 'toolbar');
      appendHandoffScreenshot(evidenceLinks, request);
      evidenceLinks.append(fieldLink(request, '补充情况'));
      evidence.append(evidenceLinks);
      if (replied?.decision !== 'blocked' && !handoffOverdue(request)) {
        const actions = element('div', undefined, 'toolbar');
        appendHandoffActions(actions, request, device.name + ' 的步骤 ' + request.stepId);
        const observing = device.stepMonitoring?.stepId === request.stepId || request.monitoring || request.guidance;
        ((!locked && !replied && (request.challenge === 'manual-verification' || request.operatorControls && (observing || request.challenge === 'assertion-review'))) ? box : extra).append(actions);
      }
      if (device.replyError) box.append(element('p', device.replyError, 'notice error'));
      return box;
    }

    function connectionReport(device, extra) {
      const guide = device.testConnection;
      const details = element('details', undefined, 'connection-report');
      details.setAttribute('name', 'fleet-connection');
      const summary = element('summary', undefined, 'detail-trigger');
      summary.setAttribute('aria-label', device.name + ' 的设备详情与其他操作');
      summary.title = '设备详情与其他操作';
      const body = element('div', undefined, 'connection-report-body');
      const fields = element('dl');
      const seen = element('time', '—');
      seen.dataset.seen = device.id;
      for (const [label, value, className] of [
        ['机型', device.model], ['系统', device.system], ['设备码', device.id, 'identifier'],
        ['连接标识', device.connectionId, 'identifier'], ['屏幕', device.screen],
        ['最后上报', seen], ['其他节点', device.others], ['上次提示', device.previousDetail],
      ]) {
        if (!value) continue;
        const field = element('dd', undefined, className);
        field.append(value);
        fields.append(element('dt', label), field);
      }
      body.append(element('h4', device.name + ' · 设备详情'));
      if (device.preparation74 || guide?.reason === 'handshake') {
        const help = element('section', undefined, 'connection-history');
        const steps = element('ol');
        for (const text of [failureGuidance['xctest-exit-74'].next, xctest74.authorization, xctest74.restart, xctest74.contact]) {
          steps.append(element('li', text));
        }
        help.append(element('strong', 'XCTest 74 恢复步骤'), steps, element('p', xctest74.proof));
        body.append(help);
      }
      if (extra.childElementCount) body.append(extra);
      body.append(fields);
      if (guide) {
        const report = {
          'startup-timeout': failureGuidance['wda-startup-timeout'].title,
          handshake: failureGuidance['xctest-exit-74'].title,
          'usb-passed': 'Runner 已确认通过 USB 连接到这台 iPhone，并成功读取了应用窗口。',
          'usb-failed': '有线检查未能确认通过 USB 读取应用窗口。',
          'wifi-failed': '无线检查未能确认通过 Wi-Fi 读取应用窗口。',
          'probe-failed': '上次检查未能确认可以读取应用窗口。',
        };
        const history = element('section', undefined, 'connection-history');
        history.append(element('strong', '上次连接记录'), element('p', report[guide.reason] || '请查看上次检查的运行记录。'));
        if (guide.diagnostic) history.append(diagnosticFields(guide.diagnostic));
        else if (Number.isFinite(guide.checkedAt)) history.append(element('p', '检查时间 ' + localTime(guide.checkedAt), 'subline'));
        history.append(actionButton('查看完整记录', '查看 ' + device.name + ' 的完整连接记录', () => openDetail('run', guide.sourceRunId)));
        body.append(history);
      }
      details.append(summary, body);
      details.addEventListener('toggle', () => {
        if (details.open) positionFleetPopover(details);
      });
      details.addEventListener('pointerenter', (event) => {
        if (event.pointerType === 'mouse' && !details.open && !document.querySelector('.connection-report[open]:not([data-preview])')) {
          details.dataset.preview = 'true';
          details.open = true;
        }
      });
      details.addEventListener('pointerleave', () => {
        if (details.dataset.preview && !body.contains(document.activeElement)) {
          details.open = false;
          delete details.dataset.preview;
        }
      });
      summary.addEventListener('click', (event) => {
        // A click pins an existing hover preview. Native details handles touch and keyboard otherwise.
        if (details.dataset.preview) {
          event.preventDefault();
          delete details.dataset.preview;
        }
      });
      return details;
    }

    function positionFleetPopover(details) {
      const rect = details.querySelector('summary').getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 8;
      const above = rect.top - 8;
      const body = details.querySelector('.connection-report-body');
      const flip = below < Math.min(body.scrollHeight + 2, 400) && above > below;
      details.toggleAttribute('data-above', flip);
      details.style.setProperty('--report-room', Math.max(1, flip ? above : below) + 'px');
    }

    window.addEventListener('resize', () => {
      for (const report of document.querySelectorAll('.connection-report[open], .step-observations[open]')) positionFleetPopover(report);
    });

    document.addEventListener('pointerdown', (event) => {
      for (const report of document.querySelectorAll('.connection-report[open], .step-observations[open]')) {
        if (!report.contains(event.target)) {
          report.open = false;
          delete report.dataset.preview;
        }
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      for (const report of document.querySelectorAll('.connection-report[open], .step-observations[open]')) {
        if (report.contains(document.activeElement)) report.querySelector('summary').focus();
        report.open = false;
        delete report.dataset.preview;
      }
    });

    function iphoneConnectionGuide(device, extra) {
      const guide = device.testConnection;
      const box = element('section', undefined, 'fleet-connection-guide');
      box.setAttribute('aria-label', device.name + ' 的测试连接');
      const feedback = element('p', undefined, 'subline');
      feedback.setAttribute('role', 'status');
      const actions = element('div', undefined, 'connection-actions');
      const retryButtons = [];
      const appName = !device.preparation74 && [${JSON.stringify(defaultAppIds.ios)}, ${JSON.stringify(defaultAppIds.android)}].includes(guide?.appId) ? '花火' : '待测 App';
      function button(label, mode) {
        const b = actionButton(label, device.name + ' · ' + label, async () => {
          if (state.retryingConnections.has(device.id)) return;
          const session = state.session;
          state.retryingConnections.add(device.id);
          for (const item of retryButtons) item.disabled = true;
          feedback.textContent = '正在提交连接检查…';
          try {
            await api('/devices/' + encodeURIComponent(device.id) + '/retry-test-connection', { body: { sourceRunId: guide.sourceRunId, mode } });
            if (session === state.session) feedback.textContent = '连接检查已排队。';
          } catch (error) {
            if (session !== state.session) return;
            if (error.status === 401) disconnect(errorMessage(error));
            else feedback.textContent = errorMessage(error);
          } finally {
            if (session === state.session) {
              state.retryingConnections.delete(device.id);
              for (const item of retryButtons) item.disabled = false;
              refresh();
            }
          }
        });
        b.disabled = state.retryingConnections.has(device.id);
        retryButtons.push(b);
        return b;
      }
      let headline, next, showRecoverySteps = false;
      const handshake = failureGuidance['xctest-exit-74'];
      if (device.preparation74) {
        headline = handshake.title;
        next = device.preparation74 === 'retried' ? xctest74.restart : handshake.next;
        actions.append(preparationButton(device, '重试测试连接'));
        showRecoverySteps = true;
      } else if (['locked', 'screen-off', 'after-unlock'].includes(device.status) || guide.state === 'offline') {
        next = device.detail;
      } else if (guide.state === 'unlock') {
        next = '请解锁这台 iPhone。';
      } else if (guide.state === 'pending') {
        next = '正在检查连接。请留意这台 iPhone，若出现 XCTest 授权提示，请在手机上输入锁屏密码。';
        actions.append(actionButton('查看进度', '查看 ' + device.name + ' 的连接检查进度', () => openDetail('run', guide.pendingRunId)));
      } else if (guide.state === 'busy' || guide.state === 'prepare') {
        next = device.detail || (guide.state === 'busy' ? '设备正在使用，稍后可重试连接。' : '请先准备这台 iPhone。');
      } else if (guide.reason === 'usb-passed') {
        if (device.debugTransport === 'wireless') {
          next = '上次有线检查已通过。请解锁 iPhone，打开' + appName + '，再检查无线连接。';
          actions.append(button('检查无线连接', 'wifi'));
        } else {
          next = '有线连接正常，可以开始测试。需要无线测试时，请拔线后检查无线连接。';
          actions.append(button('已拔线，检查无线连接', 'wifi'));
        }
      } else if (guide.reason === 'startup-timeout') {
        headline = failureGuidance['wda-startup-timeout'].title;
        next = failureGuidance['wda-startup-timeout'].next.replace('待测 App', appName);
        actions.append(button('重试测试连接', 'current'));
      } else if (guide.reason === 'handshake') {
        headline = handshake.title;
        next = guide.lastMode ? xctest74.restart : handshake.next.replace('待测 App', appName);
        const usb = Boolean(guide.lastMode) || device.debugTransport === 'usb';
        actions.append(button(usb ? '重试有线连接' : '重试当前连接', usb ? 'usb' : 'current'));
        if (device.debugTransport === 'wireless') {
          extra.append(usb ? button('重试当前无线连接', 'current') : button('接线后检查有线连接', 'usb'));
        }
        showRecoverySteps = true;
      } else if (guide.reason === 'usb-failed') {
        const wired = device.debugTransport === 'usb';
        headline = '上次有线窗口检查未通过。';
        next = (wired ? '保持接线，' : '用数据线接到这台 Mac，') + '打开' + appName + '并保持亮屏，再重试。';
        actions.append(button(wired ? '重试有线连接' : '检查有线连接', 'usb'));
      } else {
        const wifi = guide.reason === 'wifi-failed' || guide.lastMode === 'wifi';
        next = wifi ? '无线连接检查未通过。请让 iPhone 和 Mac 连上同一 Wi-Fi，解锁手机并打开' + appName + '。'
          : '上次未能读取应用画面。请解锁 iPhone 并打开' + appName + '。';
        actions.append(button(wifi ? '重试无线连接' : '重试连接', wifi ? 'wifi' : 'current'), button('已接线，检查有线连接', 'usb'));
      }
      if (actions.children.length > 1) extra.append(...Array.from(actions.children).slice(1));
      if (showRecoverySteps) actions.append(actionButton('恢复步骤', '查看 ' + device.name + ' 的 XCTest 74 恢复步骤', (trigger) => {
        const details = trigger.closest('.fleet-device').querySelector('.connection-report');
        delete details.dataset.preview;
        details.open = true;
        details.querySelector('summary').focus();
      }));
      if (headline) box.append(element('p', headline, 'connection-next'));
      if (next) box.append(element('p', next, headline ? 'subline' : 'connection-next'));
      if (actions.childElementCount) box.append(actions);
      box.append(feedback);
      return box;
    }

    function renderPendingReview(device) {
      const review = device.pendingReview;
      const box = element('section', undefined, 'fleet-review');
      box.setAttribute('aria-label', device.name + ' 需人工复核的步骤');
      const evidence = element('div', undefined, 'review-evidence');
      const notes = element('div');
      if (review.expected) notes.append(element('strong', /^(出现|显示)「/.test(review.expected)
        ? '请核对手机上是否' + review.expected + '。' : '请核对 · ' + review.expected));
      else if (review.caseCondition) notes.append(element('strong', '用例通过条件 · ' + review.caseCondition));
      notes.append(element('p', review.message || 'Runner 未能核实这一步的结果。', 'fleet-note'));
      if (review.observation && review.observation !== review.message) notes.append(element('p', review.observation, 'subline'));
      if (review.hasScreenshot) {
        const range = review.publicDocumentScreenshot;
        notes.append(element('p', review.screenshotScope === 'document' && range
          ? '公开文档正文 · 从「' + range.startText + '」到「' + range.endText + '」'
          : range ? '截图 · 当前可见区域，未取得完整正文。' : '截图 · 当前可见区域', 'subline'));
        const photo = element('a', undefined, 'review-photo');
        photo.href = apiPrefix + '/runs/' + encodeURIComponent(review.runId) + '/review-screenshot?at=' + encodeURIComponent(review.updatedAt);
        photo.target = '_blank';
        photo.rel = 'noopener';
        photo.setAttribute('aria-label', '放大查看' + device.name + ' 的步骤截图（新标签页）');
        const image = element('img');
        image.alt = device.name + ' 这一步的现场截图';
        image.loading = 'lazy';
        image.addEventListener('error', () => {
          photo.remove();
          notes.append(element('p', '现场截图加载失败。', 'subline'));
        }, {once: true});
        image.src = photo.href;
        photo.append(image);
        evidence.append(photo);
      } else notes.append(element('p', '本次未保存现场截图。', 'subline'));
      evidence.append(notes);
      const actions = element('div', undefined, 'review-actions');
      const update = device.reviewUpdate;
      const label = update === 'sending' ? '正在确认…' : update === 'acknowledged' ? '已确认' : '确认设备可接任务';
      const confirm = actionButton(label, device.name + ' · 确认设备可接任务', (button) => acknowledgeRunReview(review.runId, button, device.name, review.updatedAt));
      confirm.className = 'button';
      confirm.disabled = Boolean(update);
      const detail = actionButton('用例详情', '查看 ' + review.caseTitle + ' 的执行记录', () => openDetail('run', review.runId));
      actions.append(confirm, detail);
      box.append(evidence, actions);
      return box;
    }

    function preparationButton(device, label) {
      return actionButton(label, label + ' ' + device.name, () => {
        const actual = (state.deviceNode && !desktopNode ? filteredNode?.devices : state.devices)?.find((d) => d.id === device.id);
        if (actual) void prepareDevice(actual, device.nodeId);
      });
    }

    function stepObservations(device, previous) {
      const stepId = device.activeStep;
      const key = JSON.stringify([device.runId, stepId]);
      const latest = device.stepMonitoring;
      const sequence = latest?.sequence || 0;
      const details = previous.get(key) || element('details', undefined, 'step-observations');
      if (!details.firstChild) {
        details.dataset.key = key;
        const summary = element('summary');
        summary.setAttribute('aria-label', '查看 ' + device.name + ' 当前步骤的观测记录');
        const list = element('ol', undefined, 'event-list');
        const panel = element('section', undefined, 'connection-report-body');
        panel.setAttribute('aria-label', '本步监测记录');
        panel.append(element('h4', '本步监测记录'), list);
        details.append(summary, panel);
        let pending;
        async function loadRecords() {
          const version = details.dataset.sequence;
          if (details.open && details.isConnected) positionFleetPopover(details);
          if (!details.open || list.dataset.loaded === version || pending === version) return;
          pending = version;
          if (!list.children.length) list.append(element('li', '正在读取…'));
          try {
            const {observations} = await api('/runs/' + encodeURIComponent(device.runId) + '/step-observations?step=' + encodeURIComponent(stepId));
            if (details.dataset.sequence !== version) return;
            const rows = [];
            for (const event of observations) {
              const last = rows.at(-1);
              if (last && last.message === event.message) last.count++;
              else rows.push({message: event.message, count: 1});
            }
            list.replaceChildren(...rows.map(r => element('li', r.message + (r.count > 1 ? '（连续 ' + r.count + ' 次）' : ''))));
            if (!rows.length) list.append(element('li', '尚未收到这一步的观测。'));
            list.dataset.loaded = version;
          } catch {
            if (details.dataset.sequence === version) list.replaceChildren(element('li', '记录暂时无法读取，可收起后再展开。'));
          } finally {
            if (pending === version) pending = undefined;
            if (details.open && details.isConnected) positionFleetPopover(details);
          }
        }
        details.addEventListener('toggle', loadRecords);
        details.addEventListener('step-update', loadRecords);
        details.addEventListener('pointerenter', event => {
          if (event.pointerType === 'mouse' && !details.open) {
            details.dataset.preview = 'true';
            details.open = true;
          }
        });
        details.addEventListener('pointerleave', () => {
          if (details.dataset.preview) { delete details.dataset.preview; details.open = false; }
        });
        summary.addEventListener('click', event => {
          if (details.dataset.preview) { event.preventDefault(); delete details.dataset.preview; }
        });
      }
      details.toggleAttribute('data-live', device.connected && !device.locked && !device.runnerOffline);
      details.firstChild.textContent = '监测 · ' + (latest?.message || '等待本步首次观测');
      if (details.dataset.sequence !== String(sequence)) {
        details.dataset.sequence = String(sequence);
        details.dispatchEvent(new Event('step-update'));
      }
      return details;
    }

    function fleetDeviceRow(device, previousMac, previousObservations) {
      const row = element('li', undefined, 'fleet-device');
      row.dataset.deviceId = device.id;
      const identity = element('div', undefined, 'fleet-identity');
      row.toggleAttribute('data-attention', device.needsAction);
      const meta = element('span', device.system, 'fleet-meta subline');
      meta.append(element('span', device.connectionLabel, 'fleet-link-state' + (device.connected ? ' online' : '')));
      identity.append(element('span', device.name, 'entity'), meta);
      const task = element('div', undefined, 'fleet-task');
      const next = element('div', undefined, 'fleet-next');
      const extra = element('div', undefined, 'device-extra');
      const batch = device.batch;
      const review = device.pendingReview;
      const runLink = device.runId && actionButton(device.caseId, '查看用例 ' + device.caseId, () => openDetail('run', device.runId));
      if (batch || runLink || review) {
        const title = review ? element('strong', review.caseTitle) : batch ? batchLink(batch.title, batch.batchId) : runLink;
        title.classList.add('work-title');
        task.append(title);
        if (batch) {
          if (runLink) extra.append(runLink);
          extra.append(batchLink('查看批次报告', batch.batchId, true));
        }
        if (review && (review.stepLabel || review.stepId)) task.append(element('span', review.stepLabel || review.stepId, 'subline'));
        const caption = [review || batch?.status === 'needs-review' ? '需人工复核' : device.status === 'offline' ? '等待重连' : device.status === 'unauthorized' ? '等待授权' :
          device.windowRecovery === 'waiting' && !device.locked && !device.install ? '设备已连接，等待 App 窗口' :
          device.request?.monitoring && !device.locked && !device.install ? '正在核验' : device.status === 'waiting-human' ? (device.locked ? '等待解锁' : device.install ? '等待安装确认' : '等待人工') :
          device.windowRecovery === 'verified' ? 'App 窗口已恢复' : device.runId ? '执行中' : batch?.status === 'queued' ? '排队中' : '批次进行中'];
        if (device.progress) {
          const {done, total, unit} = device.progress;
          const label = (unit === '条用例' || device.progress.branched ? '已处理 ' : '已完成 ') + done + ' / ' + total + ' ' + unit;
          caption.push(label);
          const line = element('progress', undefined, 'row-progress');
          line.max = total;
          line.value = done;
          line.setAttribute('aria-label', device.name + (unit === '步' ? ' 当前用例进度' : ' 批次进度'));
          line.setAttribute('aria-valuetext', label);
          row.append(line);
        }
        task.append(element('span', caption.join(' · '), 'work-caption'));
        const flowRunId = review?.runId || device.runId;
        if (batch && (!review || review.batchId === batch.batchId)) task.append(actionButton('执行流程图', '查看 ' + device.name + ' 当前任务的执行流程图', () => openFleetBatchFlow(batch, flowRunId)));
        else if (flowRunId) task.append(actionButton('执行流程图', '查看 ' + device.name + ' 当前任务的执行流程图', () => openFlow(flowRunId, null, review?.caseTitle || device.caseId)));
      } else if (device.status !== 'offline') task.append(tag(device.status));
      if (review) next.append(renderPendingReview(device));
      if (device.status === 'offline' || device.status === 'unauthorized') {
        const wireless = device.wirelessReconnect;
        if (wireless) next.prepend(wirelessActions(device, wireless, previousMac));
        else next.prepend(element('p', device.detail, 'fleet-note'));
        if (device.request && !device.request.reply) extra.append(element('p', '连接后继续 · ' + device.request.prompt), fieldLink(device.request, '反馈现场'));
      } else if (device.attention) next.prepend(renderDeviceAttention(device, extra));
      else if ((device.preparation74 || device.testConnection) && !review) next.prepend(iphoneConnectionGuide(device, extra));
      else if (!device.runId && device.detail && device.status !== 'ready' && !review)
        next.prepend(element('p', device.detail, 'fleet-note'));
      if (device.canPrepare && !device.preparation74) {
        const label = device.readiness === 'blocked' ? '重新检查设备' : '检查设备';
        next.append(preparationButton(device, label));
      }
      if (device.runId && device.activeStep) next.append(stepObservations(device, previousObservations));
      row.append(identity, task, next, connectionReport(device, extra));
      return row;
    }

    function deviceWorkProgress(batch, run) {
      const steps = run?.job?.steps?.length;
      if ((!batch || batch.total === 1) && steps > 0 && Number.isInteger(run.completedSteps) && run.completedSteps >= 0 && run.completedSteps <= steps)
        return {done: run.completedSteps, total: steps, unit: '步', branched: run.job.steps.some(step => step.action === 'branch')};
      if (Number.isInteger(batch?.total) && batch.total > 0 && Number.isInteger(batch.finished) && batch.finished >= 0 && batch.finished <= batch.total)
        return {done: batch.finished, total: batch.total, unit: '条用例'};
      return null;
    }

    function connectionLabel(device, connected) {
      if (!connected) return device.connection === 'unauthorized' ? '待授权' : '离线';
      if (device.connection !== 'connected') return '其他节点在线';
      if (device.debugTransport === 'usb') return 'USB 调试';
      if (device.debugTransport === 'wireless') return '无线调试';
      if (device.platform === 'android' && (/_adb-tls-connect\._tcp\.?$/i.test(device.connectionId) || /:\d+$/.test(device.connectionId)))
        return '无线调试';
      return '已连接';
    }

    function renderOverview() {
      const loaded = state.authenticated && state.hasSnapshot;
      const runs = new Map(state.runs.filter((run) => run.status === 'running').map((run) => [run.deviceId || run.job.deviceId, run]));
      const batches = new Map(state.batches.map((batch) => [batch.batchId, batch]));
      const waiting = new Map(handoffs.requests.filter((h) => h.state === 'waiting' && !handoffOverdue(h)).map((h) => [h.runId, h]));
      const selected = desktopNode || state.deviceNode;
      const scoped = selected && !desktopNode ? filteredNode?.id === selected ? filteredNode : null : state;
      const groups = new Map(state.nodes.filter((n) => !selected || n.id === selected).map((node) => [node.id, {
        id: node.id, name: node.name || node.id, online: node.online, version: node.version, arch: node.arch, devices: [], shared: 0 }]));
      const isConnected = (d) => d.connection === 'connected' || Boolean(d.nodes?.length);
      const isIdle = (d) => !runs.has(d.id) && deviceStatus(d) === 'ready' && !d.quarantined && !d.activeBatchId;
      // The snapshot already contains one row per hardware hash, including shared devices.
      const distribution = { android: {online: 0, total: 0}, ios: {online: 0, total: 0} };
      const appleLabel = state.devices.some(d => d.platform === 'ios' && /^iPad/i.test(d.model)) ? 'iOS' : 'iPhone';
      const teamChoices = new Map();
      let testing = 0, idle = 0;
      for (const device of state.devices) {
        if (selected && !desktopNode && device.wirelessReconnect) teamChoices.set(device.id, device.wirelessReconnect);
        const platform = distribution[device.platform];
        platform.total++;
        if (!isConnected(device)) continue;
        platform.online++;
        if (runs.has(device.id)) testing++;
        else if (isIdle(device)) idle++;
      }
      const online = distribution.ios.online + distribution.android.online;
      const seenAt = new Map();
      const names = new Map();
      for (const group of groups.values()) names.set(group.name, (names.get(group.name) || 0) + 1);
      for (const group of groups.values()) {
        if (names.get(group.name) > 1 && group.name !== group.id) group.name += ' · ' + group.id;
      }
      for (const device of scoped?.devices || []) {
        if (fleetFilter.platform && device.platform !== fleetFilter.platform) continue;
        const active = runs.get(device.id);
        const run = !selected || active?.nodeId === selected ? active : null;
        const primary = selected || run?.nodeId || device.nodeId;
        seenAt.set(device.id, device.lastSeenAt);
        if (!groups.has(primary)) groups.set(primary, { id: primary, name: primary === device.nodeId ? device.nodeName || primary : primary, online: null, devices: [], shared: 0 });
        const others = (device.nodes || []).filter((node) => node.id !== primary);
        for (const node of others) {
          const group = groups.get(node.id);
          if (group) group.shared++;
        }
        const review = !active && device.pendingReview;
        const batch = batches.get(run?.batchId || (!active && (review?.batchId || device.activeBatchId)));
        let status = deviceStatus(device);
        const connected = isConnected(device);
        const locked = connected && deviceLockState(device) === 'locked';
        const candidate = run && waiting.get(run.job.runId);
        const request = candidate && candidate.deviceId === device.id ? candidate : null;
        const step = request && run.job.steps.find((item) => item.id === request.stepId);
        const build = run?.job.versionConfig;
        const install = run?.installPrompt && { ...run.installPrompt,
          expected: build?.expectedBuild ? '目标版本 ' + build.expectedVersion + '（构建 ' + build.expectedBuild + '）'
            : build?.expectedVersion ? '目标版本 ' + build.expectedVersion : '本次任务指定的 APK' };
        const detail = status === 'offline' && groups.get(primary).online === false
          ? '请在这台 Mac 上打开花火 Harness。' : deviceStatusDetail(device, status);
        const helperApproval = !active && connected && detail?.startsWith('请在这台手机上确认安装测试助手');
        const canPrepare = !active && !helperApproval && canPrepareDevice(device, status);
        const preparation74 = canPrepare && !review && connected && !locked && hasPreparation74(device)
          ? (retried74Preparations.get(device.id) === primary ? 'retried' : 'first') : undefined;
        if (run && connected) status = (request && !request.monitoring && !request.reply) || locked || install ? 'waiting-human' : 'running';
        const attention = Boolean(request || install || run && locked);
        const needsAction = Boolean(helperApproval || request && !request.monitoring && !request.reply || install || locked || run && !connected || status === 'unauthorized' || device.businessReviewPending ||
          (canPrepare && status === 'blocked') || (device.testConnection?.state === 'ready' && device.testConnection.reason !== 'usb-passed'));
        const waitIndex = step ? run.job.steps.indexOf(step) + 1 : 0;
        groups.get(primary).devices.push({
          id: device.id, name: deviceName(device), system: [platformName(device.platform), device.osVersion].filter(Boolean).join(' '),
          model: deviceModelDetail(device), connectionId: device.connectionId, debugTransport: device.debugTransport,
          connectionLabel: connectionLabel(device, connected), screen: deviceScreenStatus(device), nodeId: primary,
          previousDetail: status === 'offline' || preparation74 ? device.detail : undefined, runnerOffline: groups.get(primary).online === false,
          wirelessReconnect: teamChoices.get(device.id) || device.wirelessReconnect,
          windowRecovery: device.connection === 'connected' && device.nodeId === run?.nodeId ? run?.stepMonitoring?.windowRecovery : undefined,
          status, activeStep: run?.job?.steps?.[run.completedSteps ?? 0]?.id, stepMonitoring: run?.stepMonitoring, readiness: device.readiness, detail, canPrepare, preparation74, connected, locked, request, install, testConnection: device.testConnection,
          goal: request && run.job.businessContext?.goal, proof: request && handoffProof(step),
          attention, needsAction, waitStep: waitIndex ? '第 ' + waitIndex + ' / ' + run.job.steps.length + ' 步' : '', replyError: request && handoffs.errors.get(request.requestId),
          others: others.map((node) => groups.get(node.id)?.name || node.name || node.id).join('、'),
          batch: batch && {batchId: batch.batchId, title: batch.title, status: batch.status}, progress: install ? null : deviceWorkProgress(batch, run),
          caseId: run?.job.caseId, runId: run?.job.runId, pendingReview: review, reviewUpdate: review && reviewUpdates.get(review.runId + '/' + review.updatedAt),
        });
      }
      const byName = (a, b) => fleetNames.compare(a.name, b.name) || a.id.localeCompare(b.id);
      const filtering = Boolean(fleetFilter.platform || fleetFilter.attention);
      let actionCount = 0;
      for (const group of groups.values()) {
        const actionable = group.devices.filter(device => device.needsAction);
        actionCount += actionable.length;
        if (fleetFilter.attention) group.devices = actionable;
        group.devices.sort(byName);
      }
      const ordered = [...groups.values()].filter(group => !filtering || group.devices.length).sort(byName);
      const totals = loaded ? state.totals : null;
      const ratios = [
        ['runners', state.nodes.filter((node) => node.online).length, state.nodes.length],
        ['online', online, state.devices.length], ['idle', idle, online], ['testing', testing, online],
      ];
      const onlineMacs = !desktopNode && state.nodes.filter(n => n.online).map(n => [n.id, n.name]);
      const fingerprint = JSON.stringify([loaded, totals, ratios, distribution, appleLabel, ordered, fleetFilter, actionCount, selected, Boolean(scoped), onlineMacs]);
      const fleet = byId('overview-runners');
      const updateSeen = () => {
        for (const time of fleet.querySelectorAll('[data-seen]')) {
          const at = seenAt.get(time.dataset.seen);
          if (Number.isFinite(at)) time.textContent = localTime(at);
        }
      };
      if (fingerprint === overviewFingerprint) { updateSeen(); return; }
      const expanded = new Set([...fleet.querySelectorAll('.connection-report[open]:not([data-preview])')].map((d) => d.closest('[data-device-id]').dataset.deviceId));
      const previousObservations = new Map([...fleet.querySelectorAll('.step-observations')].map(d => [d.dataset.key, d]));
      const chosenMacs = new Map([...fleet.querySelectorAll('select[data-wireless-device]')].map(s => [s.dataset.wirelessDevice, s.value]));
      const focus = document.activeElement;
      const focusedRunner = focus?.matches('.runner-head') ? focus.parentElement.dataset.nodeId : null;
      const focusedDevice = focus?.closest('[data-device-id]')?.dataset.deviceId;
      const focusedLabel = focus?.getAttribute('aria-label') || focus?.textContent;
      overviewFingerprint = fingerprint;
      byId('overview-passed').textContent = totals ? totals.passed.toLocaleString('zh-CN') : '—';
      byId('overview-failed').textContent = totals ? totals.failed.toLocaleString('zh-CN') : '—';
      byId('overview-failed').toggleAttribute('data-alert', Boolean(totals?.failed));
      const decided = totals ? totals.passed + totals.failed : 0;
      byId('passed-bar').style.width = (decided ? 100 * totals.passed / decided : 0) + '%';
      byId('failed-bar').style.width = (decided ? 100 * totals.failed / decided : 0) + '%';
      byId('overview-inconclusive').textContent = totals ? (totals.inconclusive ?? 0).toLocaleString('zh-CN') : '—';
      byId('overview-blocked').textContent = totals ? totals.blocked.toLocaleString('zh-CN') : '—';
      byId('overview-human').textContent = totals ? totals.humanRequests.toLocaleString('zh-CN') + ' 次' : '—';
      byId('overview-human-wait').textContent = totals?.timedRuns && totals.humanWaitMs != null ? '已计时用例共等待 ' + fleetDuration(totals.humanWaitMs) : '';
      byId('overview-duration').textContent = totals?.timedRuns ? fleetDuration(totals.executionMs) : '—';
      byId('overview-timed-runs').textContent = totals?.timedRuns ? '已计时 ' + totals.timedRuns + ' 条'
        + (totals.averageMs != null ? ' · 平均 ' + fleetDuration(totals.averageMs) + '（已扣除等待人工）' : '') : totals ? '尚无计时记录' : '';
      const ranks = byId('overview-ranks');
      ranks.replaceChildren();
      for (const [label, peak, format] of [['耗时最长', totals?.longestRun, fleetDuration],
        ['人工确认最多', totals?.mostHumanRequests, n => n + ' 次']]) {
        if (!peak) continue;
        const detail = element('dd');
        detail.append(actionButton(peak.caseId, '查看' + label + '的用例 ' + peak.caseId, () => openDetail('run', peak.runId)),
          element('small', format(peak.value) + (peak.ties > 1 ? ' · 并列 ' + peak.ties + ' 条' : '')));
        ranks.append(element('dt', label), detail);
      }
      ranks.hidden = !ranks.childElementCount;
      byId('overview-other').textContent = totals ? '需人工复核 ' + totals.needsReview + '　·　已中断 ' + totals.interrupted : loaded ? '暂无用例统计。' : '正在读取用例统计…';
      for (const [key, value, denominator] of ratios) {
        byId('ratio-' + key).replaceChildren(...(loaded ? [element('strong', value), ' / ' + denominator] : ['—']));
      }
      byId('ios-family-label').textContent = appleLabel;
      for (const button of document.querySelectorAll('.distribution-row')) {
        const key = button.dataset.platform;
        const label = button.querySelector('.legend').textContent;
        const {online: available, total} = distribution[key];
        button.disabled = !loaded;
        button.setAttribute('aria-pressed', String(fleetFilter.platform === key));
        button.setAttribute('aria-label', label + (loaded ? '，' + available + ' 台在线，共 ' + total + ' 台，筛选设备' : '，正在读取'));
        button.querySelector('strong').textContent = loaded ? available + ' / ' + total : '—';
        byId(key + '-bar').style.width = (state.devices.length ? 100 * total / state.devices.length : 0) + '%';
      }
      const clear = byId('clear-platform');
      clear.hidden = !fleetFilter.platform;
      clear.textContent = (fleetFilter.platform === 'ios' ? appleLabel : 'Android') + ' ×';
      clear.setAttribute('aria-label', '清除平台筛选');
      const toggle = byId('attention-filter');
      toggle.hidden = !actionCount && !fleetFilter.attention;
      toggle.textContent = actionCount + ' 台待处理';
      toggle.setAttribute('aria-pressed', String(fleetFilter.attention));
      fleet.replaceChildren(...ordered.map((group, index) => {
        const section = element('details', undefined, 'runner-group');
        section.dataset.nodeId = group.id;
        const foldKey = [fleetFilter.platform, fleetFilter.attention, group.id].join('/');
        let lastOpen = runnerExpansion.get(foldKey) ?? (filtering || index === 0);
        section.open = lastOpen;
        section.addEventListener('toggle', () => {
          if (section.isConnected && section.open !== lastOpen) {
            lastOpen = section.open;
            runnerExpansion.set(foldKey, lastOpen);
          }
        });
        const head = element('summary', undefined, 'runner-head');
        const name = element('h3', group.name);
        name.title = group.id;
        head.append(name);
        if (group.version) head.append(element('span', 'v' + group.version, 'panel-count runner-version'));
        if (group.online !== null) head.append(tag(group.online ? 'online' : 'offline'));
        const busy = group.devices.filter(d => d.runId).length;
        const pending = group.devices.filter(d => d.needsAction).length;
        const count = ['在线 ' + group.devices.filter(d => d.connected).length + ' / ' + group.devices.length,
          busy && busy + ' 台测试中', pending && pending + ' 台待处理', !filtering && group.shared && '另可见 ' + group.shared + ' 台共享设备'].filter(Boolean).join(' · ');
        head.append(element('span', count, 'panel-count runner-count'));
        section.append(head);
        if (group.devices.length) {
          const columns = element('div', undefined, 'device-columns');
          columns.setAttribute('aria-hidden', 'true');
          columns.append(...['设备','当前任务','下一步'].map(label => element('span', label)));
          const list = element('ul', undefined, 'fleet-devices');
          list.append(...group.devices.map(device => fleetDeviceRow(device, chosenMacs.get(device.id), previousObservations)));
          section.append(columns, list);
        } else if (!group.shared) {
          section.append(element('p', '暂无设备', 'runner-empty'));
        }
        return section;
      }));
      updateSeen();
      for (const panel of fleet.querySelectorAll('.step-observations[open]')) positionFleetPopover(panel);
      for (const row of fleet.querySelectorAll('[data-device-id]')) {
        const id = row.dataset.deviceId;
        if (expanded.has(id)) row.querySelector('.connection-report').open = true;
        if (id === focusedDevice) [...row.querySelectorAll('a,button,select,summary')].find((x) => (x.getAttribute('aria-label') || x.textContent) === focusedLabel)?.focus({ preventScroll: true });
      }
      if (focusedRunner) [...fleet.querySelectorAll('.runner-group')].find(g => g.dataset.nodeId === focusedRunner)?.querySelector('.runner-head').focus({preventScroll:true});
      note('overview-runner-empty', !loaded || selected && !scoped ? '正在读取设备…' : ordered.length ? '' : filtering ? '当前筛选下没有匹配的设备。' : '暂无 Runner 接入。');
    }

    function renderAnalysis() {
      const loaded = state.authenticated && state.hasSnapshot && state.totals !== null;
      const inventory = new Map(state.devices.map((device) => [device.id, device]));
      const rows = (state.deviceStats || []).map((row) => {
        const device = inventory.get(row.deviceId);
        return { ...row, name: device ? deviceLabel(device) : platformName(row.platform),
          os: [platformName(row.platform), device?.osVersion].filter(Boolean).join(' ') };
      }).sort((a, b) => b.attempts - a.attempts || a.name.localeCompare(b.name, 'zh-CN') || a.deviceId.localeCompare(b.deviceId));
      const fingerprint = JSON.stringify([loaded, rows]);
      if (analysisFingerprint === fingerprint) return;
      analysisFingerprint = fingerprint;
      const android = rows.filter((row) => row.platform === 'android').length;
      byId('mix-count').textContent = loaded ? rows.length : '—';
      for (const [id, label, count] of [['android','Android',android], ['ios','iOS',rows.length - android]]) {
        byId('mix-' + id).textContent = label + (loaded ? ' ' + count + ' 台' : ' —');
        byId('mix-' + id + '-bar').style.width = (rows.length ? 100 * count / rows.length : 0) + '%';
      }
      const max = rows[0]?.attempts || 1;
      const rate = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
      byId('analysis-rows').replaceChildren(...rows.map((item) => {
        const row = element('tr');
        row.dataset.deviceId = item.deviceId;
        const name = element('th');
        name.scope = 'row';
        name.append(element('span', item.name, 'entity'), element('span', item.os + ' · ' + item.deviceId.slice(0, 8), 'subline'));
        row.append(name);
        const volume = cell(row, item.attempts + ' 次');
        const track = element('span', undefined, 'volume-track');
        track.setAttribute('aria-hidden', 'true');
        const fill = element('i');
        fill.style.width = (100 * item.attempts / max) + '%';
        track.append(fill);
        volume.append(track);
        const samples = item.passed + item.failed;
        for (const key of ['passed','failed']) {
          const value = cell(row, samples ? rate.format(item[key] / samples) : '—', key === 'failed' && item.failed ? 'has-failures' : '');
          value.append(element('span', item[key] + ' / ' + samples, 'subline'));
          if (key === 'failed' && item.latestFailure) {
            value.append(actionButton('最近失败', '查看' + item.name + '最近一次失败', () => openDetail('run', item.latestFailure.runId)));
          }
        }
        const inconclusive = item.inconclusive ?? 0;
        const active = item.attempts - samples - inconclusive - item.blocked - item.needsReview - item.interrupted;
        const other = [[inconclusive,'结果未能核实'],[item.blocked,'执行受阻'],[item.needsReview,'需人工复核'],[item.interrupted,'中断'],[active,'执行中']]
          .filter(([count]) => count > 0).map(([count,label]) => label + ' ' + count);
        cell(row, other.join(' · ') || '—');
        const columns = ['参与次数','通过率','失败率','其他结果'];
        for (let i = 0; i < columns.length; i++) row.cells[i + 1].dataset.label = columns[i];
        return row;
      }));
      byId('analysis-list').hidden = !rows.length;
      note('analysis-empty', rows.length ? '' : loaded ? '还没有设备领取过用例。' : '正在读取执行记录…');
    }

    function savedConversationId() {
      try {
        const id = sessionStorage.getItem('huahuo-current-conversation');
        return /^[\w-]{1,128}$/.test(id || '') ? id : '';
      } catch { return ''; }
    }

    function rememberConversation(id) {
      chat.id = id;
      try {
        if (id) sessionStorage.setItem('huahuo-current-conversation', id);
        else sessionStorage.removeItem('huahuo-current-conversation');
      } catch { /* The conversation still works when session storage is unavailable. */ }
    }

    function element(tag, value, className) {
      const node = document.createElement(tag);
      if (value !== undefined) node.textContent = value;
      if (className) node.className = className;
      return node;
    }

    function note(id, value, tone = '') {
      const item = byId(id);
      item.textContent = value;
      item.classList.toggle('error', tone === 'error');
      item.classList.toggle('success', tone === 'success');
      item.hidden = !value;
    }

    function tag(value) {
      const [label, tone] = Object.hasOwn(statuses, value) ? statuses[value] : [String(value || '未知'), ''];
      return element('span', label, 'tag' + (tone ? ' ' + tone : ''));
    }

    function localTime(epoch) {
      return Number.isFinite(epoch) ? formatter.format(epoch) : '—';
    }

    function platformName(platform) {
      return platform === 'ios' ? 'iOS' : 'Android';
    }

    function deviceName(device) {
      return device.name?.trim() || device.model;
    }

    function deviceModelDetail(device) {
      return deviceName(device) === device.model ? '' : device.model;
    }

    function deviceLabel(device) {
      return [deviceName(device), deviceModelDetail(device)].filter(Boolean).join(' · ');
    }

    function deviceLockState(device) {
      const screen = device.screen;
      if (screen?.passcodeRequired === true || screen?.unlockedSinceBoot === false) return 'locked';
      return screen?.lock ?? 'unknown';
    }

    function deviceStatus(device) {
      if (device.status === 'offline' || device.status === 'unauthorized') return device.status;
      if (device.businessReviewPending) return 'needs-review';
      if (device.preparationPending || state.preparingDevices.has(device.id)) {
        return device.verificationPhase === 'checking' ? 'preparing' : 'preparation-queued';
      }
      if (device.readiness === 'unverified' && device.verificationPhase === 'checking') return 'checking';
      if (device.status !== 'busy') {
        if (device.preparationHold === 'unlock') return 'locked';
        if (device.preparationHold === 'wake') return 'screen-off';
        if (device.preparationHold === 'auto-recheck') return 'after-unlock';
      }
      if (device.status === 'ready') {
        const lock = deviceLockState(device);
        if (device.platform === 'ios' && device.testConnection?.state === 'pending' && lock !== 'locked') return 'checking';
        if (device.platform === 'ios' && device.testConnection?.state === 'ready' && ['handshake', 'startup-timeout'].includes(device.testConnection.reason)
          && lock !== 'locked' && (lock === 'unlocked' || device.screen?.passcodeRequired === false)) return 'test-connection-failed';
        if (lock === 'locked') return 'locked';
        if (lock === 'unknown') {
          // Without an active WDA session, iOS can report whether a passcode is required without reporting the lock itself.
          const guide = device.testConnection;
          const iosReady = device.platform === 'ios' && device.screen?.passcodeRequired === false &&
            (!guide || (guide.reason === 'usb-passed' && guide.state === 'ready'));
          if (!iosReady) return 'lock-unknown';
        }
      }
      return device.status;
    }

    function canPrepareDevice(device, status = deviceStatus(device)) {
      return device.canPrepare === true && !device.preparationHold && ['unverified', 'blocked', 'busy'].includes(status)
        && ['unverified', 'blocked'].includes(device.readiness);
    }

    function hasPreparation74(device) {
      return device.platform === 'ios' && device.readiness === 'blocked' &&
        xctest74Message.test(device.detail || '');
    }

    function deviceStatusDetail(device, status) {
      const iosTimeout = device.platform === 'ios' && device.detail?.trim() === 'context deadline exceeded';
      switch (status) {
        case 'locked':
          return device.platform === 'ios' ? '请解锁这台 iPhone。' : '请解锁这台手机。';
        case 'screen-off':
          return '请点亮手机屏幕，Runner 会自动检查。';
        case 'after-unlock':
          return '手机已解锁。请保持连接，检查通过后可用。';
        case 'offline':
          return failureGuidance['device-disconnected'].next[device.platform];
        case 'unauthorized':
          return device.platform === 'android'
            ? '请解锁手机，按提示允许调试。使用无线调试时，请检查配对和连接。'
            : '请解锁 iPhone，按手机提示信任这台 Mac，并在 Xcode 完成配对。';
        case 'needs-review':
          return '设备已暂停接单。请查看这一步的执行记录，确认设备能否继续测试。';
        case 'preparation-queued':
          return '请保持手机和 Mac 执行器在线，等待执行器开始准备。';
        case 'preparing':
          return device.detail || (device.platform === 'android'
            ? '请保持连接，等待准备完成。如手机提示解锁或允许调试，请按提示操作。'
            : '执行器正在检查 iPhone 自动化连接。请保持连接，并按 iPhone 上出现的提示操作。');
        case 'checking':
          return device.detail || 'Runner 正在检查设备，请保持连接。';
        case 'unverified':
          return ['手机已连接，自动化尚未验证。', device.detail].filter(Boolean).join(' ');
        case 'blocked':
          if (iosTimeout) return '上次检查超时。请用数据线连接 iPhone，或确认它与 Mac 在同一 Wi-Fi 后再试。';
          if (device.detail?.startsWith('请解锁测试手机并保持亮屏')) return '请点亮并解锁手机。如果手机已解锁，可重新检查设备。';
          if (device.platform === 'android' && device.detail?.startsWith(failureGuidance['helper-occupied'].title)) {
            const helper = failureGuidance['helper-occupied'];
            return helper.title + ' ' + helper.next;
          }
          return device.detail?.replaceAll('重试准备', '重新检查设备') || '设备检查未通过，请确认手机已连接后再试。';
        default:
          return device.detail;
      }
    }

    function deviceScreenStatus(device) {
      const screen = device.screen;
      if (device.connection !== 'connected') return '';
      if (!screen) return '锁屏状态未知';
      const display = { on: '屏幕已亮', off: '屏幕已熄灭', unknown: '屏幕状态未知' };
      const lock = { locked: '已锁屏', unlocked: '已解锁', unknown: '当前锁屏状态未确认' };
      const keepAwake = {
        active: '保持亮屏已开启', inactive: '保持亮屏未开启',
        unsupported: '保持亮屏不支持', unavailable: '保持亮屏状态暂不可用',
      };
      const lockState = deviceLockState(device);
      const passcode = lockState === 'unknown' && screen.passcodeRequired === false ? '当前无需输入密码' : '';
      const boot = screen.unlockedSinceBoot === false ? '开机后待首次解锁'
        : screen.unlockedSinceBoot === true ? '开机后已解锁过' : '';
      return [display[screen.display], lock[lockState], passcode, boot, keepAwake[screen.keepAwake]].filter(Boolean).join(' · ');
    }

    async function api(path, { body, text = false, timeout = 12000 } = {}) {
      const binary = body instanceof File;
      const response = await fetch(apiPrefix + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
        body: binary || body === undefined ? body : JSON.stringify(body),
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(timeout)
      });
      if (response.ok && text) return response.text();
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const issues = Array.isArray(data.issues) ? data.issues.map(({ path, message }) => path.join('.') + ' · ' + message) : [];
        const message = response.status === 401 ? '会话已失效，请重新登录。' : (data.error || '请求失败');
        const error = new Error([message, ...issues].join('\n'));
        error.status = response.status;
        if (response.status === 403 && data.code === 'ACCESS_DENIED' && state.authenticated) disconnect(message, false);
        throw error;
      }
      return data;
    }

    function validateApk(file) {
      if (!/\.apk$/i.test(file.name)) throw new Error('请选择 .apk 文件。');
      if (!file.size || file.size > apkLimit) throw new Error('APK 必须大于 0 字节且不超过 512 MiB。');
    }

    async function loadBuildLibrary(target, appId) {
      const session = state.session;
      const noteId = target === 'library' ? 'library-note' : target === 'batch' ? 'regression-note' : 'chat-note';
      try {
        const catalog = await api('/android-builds' + (appId ? '?appId=' + encodeURIComponent(appId) : ''));
        if (state.session !== session || (target === 'batch' && regression?.source.appId !== appId)) return;
        if (target === 'library') {
          const list = byId('library-list');
          list.replaceChildren(...catalog.builds.map(build =>
            element('li', build.appId + ' · ' + build.versionName + ' (' + build.versionCode + ') · ' + build.apkId.slice(0, 8))));
          if (!list.children.length) list.append(element('li', '版本库暂无 APK。'));
          return;
        }
        const select = byId(target + '-install-mode');
        const previous = select.value;
        const group = select.querySelector('[data-hosted]');
        group.replaceChildren(...catalog.builds.filter(build => build.appId === (appId || catalog.defaultAppId)).map(build =>
          new Option(build.versionName + ' (' + build.versionCode + ') · ' + build.apkId.slice(0, 8), 'hosted:' + build.apkId)));
        if ([...select.options].some(option => option.value === previous)) select.value = previous;
        updateBuildFields(target);
      } catch (error) {
        if (session === state.session) note(noteId, '读取 APK 版本库失败：' + errorMessage(error), 'error');
      }
    }
    byId('library-prompt').addEventListener('click', async () => {
      const prompt = '把我指定的 APK 发布到花火版本库。使用 $huahuo-apk 或花火 Runner。首次需要授权时打开团队登录页让我确认，随后自动上传，返回包名、版本名、构建号和 SHA-256。发布说明：' + location.origin + apiPrefix + '/setup/apk.md';
      try {
        await navigator.clipboard.writeText(prompt);
        note('library-note', '已复制。在本地 Codex 粘贴指令并指定 APK 文件。');
      } catch {
        note('library-note', prompt);
      }
    });
    byId('publish-apk').addEventListener('submit', async event => {
      event.preventDefault();
      const file = byId('library-file').files[0];
      const submit = byId('publish-apk').querySelector('button');
      if (!file || submit.disabled) return;
      const session = state.session;
      try {
        validateApk(file);
        submit.disabled = true;
        note('library-note', '正在上传并读取 APK 版本…');
        const { build } = await api('/apk?publish=1', { body: file, timeout: 300000 });
        if (session !== state.session) return;
        byId('library-file').value = '';
        note('library-note', '已入库 · ' + build.versionName + ' (' + build.versionCode + ')');
        await loadBuildLibrary('library');
      } catch (error) {
        if (session === state.session) note('library-note', errorMessage(error), 'error');
      } finally {
        submit.disabled = false;
      }
    });

    function externalBuildPlatform(mode) {
      if (mode === 'android_oss') return 'android';
      if (mode === 'ios_testflight') return 'ios';
    }

    function buildUrl(value, mode) {
      if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
      const url = URL.parse(value);
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
      if (mode === 'ios_testflight' && !/^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+\/?$/i.test(value)) return null;
      return url;
    }

    function readBuildVersion(prefix) {
      const mode = byId(prefix + '-install-mode').value;
      if (!externalBuildPlatform(mode)) return;
      function read(name, validate, message) {
        const input = byId(prefix + '-' + name);
        const value = input.value.trim();
        if (!validate(value)) {
          input.focus();
          throw new Error(message);
        }
        return value;
      }
      const validVersion = (value) => /^[0-9A-Za-z][0-9A-Za-z._+~-]{0,79}$/.test(value);
      const timeout = read('install-timeout', (value) => !value || (/^\d+$/.test(value) && Number(value) >= 10 && Number(value) <= 600),
        '安装等待上限须为 10 到 600 秒。');
      const config = { installMode: mode, ...(timeout ? { installTimeoutMs: Number(timeout) * 1000 } : {}) };
      if (mode === 'android_oss') {
        return {
          ...config,
          ossUrl: read('oss-url', (value) => buildUrl(value, mode), '请输入有效的 HTTPS APK 下载链接。'),
          fileHash: read('file-hash', (value) => /^[0-9a-f]{64}$/i.test(value), '请输入 APK 的 64 位 SHA-256。').toLowerCase(),
          expectedVersion: read('android-version', validVersion, '请输入 APK 的预期 versionName。'),
          delivery: byId(prefix + '-delivery').value,
        };
      }
      return {
        ...config,
        testflightUrl: read('testflight-url', (value) => buildUrl(value, mode), '请输入 testflight.apple.com/join/ 开头的 HTTPS 邀请链接。'),
        expectedVersion: read('ios-version', validVersion, '请输入 TestFlight 中显示的预期版本。'),
        expectedBuild: read('ios-build', validVersion, '请输入 TestFlight 中显示的预期构建号。'),
      };
    }

    function updateBuildFields(prefix) {
      const select = byId(prefix + '-install-mode');
      if (prefix === 'batch') {
        const platform = byId('platform').value;
        const migratedBuild = Boolean(regression?.source.versionConfig && regression.appId !== regression.source.appId);
        for (const option of select.options) {
          const buildPlatform = option.value === 'local' || option.value.startsWith('hosted:') ? 'android' : externalBuildPlatform(option.value);
          option.hidden = Boolean(buildPlatform && buildPlatform !== platform);
          option.disabled = option.hidden || (option.value === 'original' && migratedBuild);
        }
        if (select.selectedOptions[0]?.disabled) select.value = '';
        const local = select.value === 'local';
        byId('batch-apk-field').hidden = !local;
        byId('batch-apk').disabled = !local;
      } else {
        const summary = byId('chat-build-summary');
        summary.textContent = select.value ? '测试版本 · ' + select.selectedOptions[0].textContent : '测试版本';
      }
      const oss = byId(prefix + '-oss-fields');
      const testflight = byId(prefix + '-testflight-fields');
      oss.disabled = oss.hidden = select.value !== 'android_oss';
      testflight.disabled = testflight.hidden = select.value !== 'ios_testflight';
      const external = Boolean(externalBuildPlatform(select.value));
      byId(prefix + '-install-timeout-field').hidden = !external;
      byId(prefix + '-install-timeout').disabled = !external;
    }

    async function uploadApk(file) {
      validateApk(file);
      const known = uploadedApks.get(file);
      if (known) return known;
      const { apkId } = await api('/apk', { body: file, timeout: 300000 });
      if (typeof apkId !== 'string' || !/^[0-9a-f]{64}$/.test(apkId)) throw new Error('上传后未收到 APK 标识，请重试。');
      uploadedApks.set(file, apkId);
      return apkId;
    }

    function errorMessage(error) {
      if (error.name === 'TimeoutError') return '请求超时，请重试。';
      if (error instanceof TypeError) return '连接失败，请检查服务是否可达。';
      return error.message;
    }

    function cell(row, value, className) {
      const td = element('td', undefined, className);
      if (value instanceof Node) td.append(value);
      else td.textContent = value;
      row.append(td);
      return td;
    }

    function deviceOptions() {
      const select = byId('device');
      const previouslySelected = select.value;
      const platform = byId('platform').value;
      select.replaceChildren(new Option('选择一台真机', ''));
      const mode = byId('batch-install-mode').value;
      const previousBuild = mode.startsWith('previous:') && regression?.versions?.find((b) => b.batchId === mode.slice(9));
      const externalBatch = Boolean(externalBuildPlatform(mode) || previousBuild?.versionConfig || (mode === 'original' && regression?.source.versionConfig));
      const available = (device) => device.status === 'ready' || (device.status === 'busy' && device.readiness === 'ready');
      const eligible = (device, external) => device.hardwareHash && (external ? device.canInstallBuild === true : available(device));
      const needsHosted = mode.startsWith('hosted:') || previousBuild?.hostedBuild || (mode === 'original' && regression?.source.hostedBuild);
      const devices = state.devices.filter((device) => device.platform === platform && eligible(device, externalBatch)
        && (!needsHosted || device.canInstallHostedApk));
      for (const device of devices) {
        select.add(new Option([deviceLabel(device), device.nodeName || device.nodeId, device.id.slice(0, 8)].filter(Boolean).join(' · ') + '（' + tag(device.status).textContent + '）', device.id));
      }
      select.value = devices.some((device) => device.id === previouslySelected) ? previouslySelected : '';

      const chatSelect = byId('chat-device');
      const chatSelected = chatSelect.value;
      const chatMode = byId('chat-install-mode').value;
      const chatPlatform = chatMode.startsWith('hosted:') ? 'android' : externalBuildPlatform(chatMode);
      const chatDevices = state.devices.filter((device) => (!chatPlatform || device.platform === chatPlatform)
        && eligible(device, Boolean(externalBuildPlatform(chatMode))) && (!chatMode.startsWith('hosted:') || device.canInstallHostedApk));
      const labelCounts = new Map();
      for (const device of chatDevices) {
        const label = deviceLabel(device);
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      }
      chatSelect.replaceChildren(new Option('自动选择设备', ''));
      for (const device of chatDevices) {
        const label = deviceLabel(device);
        const identity = labelCounts.get(label) > 1 ? label + ' · ' + device.id.slice(0, 8) : label;
        chatSelect.add(new Option(identity + ' · ' + tag(device.status).textContent, device.id));
      }
      // Retain an explicit choice if the handset disconnects while a message is being composed.
      if (chatSelected && !chatDevices.some((device) => device.id === chatSelected)) {
        const lastKnown = state.devices.find((device) => device.id === chatSelected);
        if (!chatPlatform || !lastKnown || lastKnown.platform === chatPlatform) {
          const label = lastKnown ? deviceLabel(lastKnown) + ' · ' + tag(deviceStatus(lastKnown)).textContent : '所选设备 · 离线';
          chatSelect.add(new Option(label, chatSelected));
        }
      }
      chatSelect.value = [...chatSelect.options].some(({ value }) => value === chatSelected) ? chatSelected : '';
    }

    function deviceNodes(device) {
      return device.nodes?.length ? device.nodes : [{ id: device.nodeId, name: device.nodeName }];
    }

    function renderDeviceList() {
      const filter = byId('device-node-filter');
      byId('desktop-local-settings').hidden = !desktopNode;
      filter.hidden = Boolean(desktopNode);
      document.querySelector('label[for="device-node-filter"]').hidden = Boolean(desktopNode);
      const nodes = new Map();
      for (const device of state.devices) {
        for (const { id, name } of deviceNodes(device)) {
          if (name || !nodes.has(id)) nodes.set(id, name || id);
        }
      }
      for (const { id, name } of state.nodes) nodes.set(id, name || id);
      const entries = [...nodes].sort((left, right) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]));
      byId('node-filter-wrap').hidden = Boolean(desktopNode) || entries.length < 2;
      const counts = new Map();
      for (const [, name] of entries) counts.set(name, (counts.get(name) ?? 0) + 1);
      const options = [['', '全部节点'], ...entries.map(([id, name]) => [id, counts.get(name) > 1 ? name + ' · ' + id : name])];
      if (!nodes.has(state.deviceNode)) state.deviceNode = '';
      if (JSON.stringify([...filter.options].map(({ value, text }) => [value, text])) !== JSON.stringify(options)) {
        filter.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
      }
      filter.value = state.deviceNode;
      filter.disabled = !state.authenticated || nodes.size === 0;
      const selected = desktopNode || state.deviceNode;
      const scoped = state.deviceNode && !desktopNode;
      const snapshot = scoped ? (filteredNode?.id === selected ? filteredNode : null) : state;
      const pending = fleetFilter.attention ? [] : (snapshot?.pendingConnections || []).filter(item => !fleetFilter.platform || item.platform === fleetFilter.platform);
      byId('pending-connection-rows').replaceChildren(...pending.map((item) => {
        const row = element('li');
        const action = item.platform === 'ios' ? '请解锁 iPhone，按提示信任这台 Mac。' : '请解锁手机。有线连接请允许 USB 调试，无线连接请完成配对。';
        row.append(element('strong', (nodes.get(item.nodeId) || item.nodeName || item.nodeId) + ' · ' + (item.model || platformName(item.platform))),
          element('span', item.connectionId, 'subline identifier'),
          element('span', item.detail || action, 'subline'));
        return row;
      }));
      byId('pending-connections').hidden = !pending.length;
      renderOverview();
    }

    async function refreshFilteredNode(onDeviceEvent = false) {
      const id = state.deviceNode;
      if (!state.authenticated || desktopNode || !id || byId('overview').hidden) return;
      const session = state.session;
      if (nodeRequest?.id === id && nodeRequest.session === session) {
        if (onDeviceEvent) nodeRequest.pending = true;
        return;
      }
      const request = { id, session, pending: false };
      nodeRequest = request;
      try {
        const result = await readDeviceSnapshot(id);
        if (request !== nodeRequest || session !== state.session || id !== state.deviceNode) return;
        filteredNode = { id, devices: result.devices, pendingConnections: result.pendingConnections || [] };
        renderDeviceList();
      } catch (error) {
        if (request !== nodeRequest || session !== state.session || id !== state.deviceNode) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('device-note', errorMessage(error), 'error');
      } finally {
        if (nodeRequest === request) {
          nodeRequest = null;
          if (request.pending) void refreshFilteredNode();
        }
      }
    }

    byId('device-node-filter').addEventListener('change', (event) => {
      state.deviceNode = event.currentTarget.value;
      filteredNode = null;
      note('device-note', '');
      renderDeviceList();
      void refreshFilteredNode();
    });

    for (const button of document.querySelectorAll('.distribution-row')) {
      button.addEventListener('click', () => {
        fleetFilter.platform = fleetFilter.platform === button.dataset.platform ? '' : button.dataset.platform;
        renderDeviceList();
        const count = byId('overview-runners').querySelectorAll('[data-device-id]').length;
        byId('fleet-filter-result').textContent = '筛选结果共 ' + count + ' 台设备。';
        if (matchMedia('(max-width: 760px)').matches) byId('overview-fleet-title').focus();
      });
    }
    byId('clear-platform').addEventListener('click', () => {
      const previous = fleetFilter.platform;
      fleetFilter.platform = '';
      renderDeviceList();
      document.querySelector('.distribution-row[data-platform="' + previous + '"]')?.focus({ preventScroll: true });
    });
    byId('attention-filter').addEventListener('click', () => {
      fleetFilter.attention = !fleetFilter.attention;
      renderDeviceList();
      if (byId('attention-filter').hidden) byId('setup-open').focus({ preventScroll: true });
    });

    function renderDevices() {
      renderDeviceList();
      deviceOptions();
    }

    function renderChatAttachments() {
      const list = byId('chat-files');
      const entries = chat.files.map((file) => ({
        name: file.name,
        remove: () => { chat.files = chat.files.filter((entry) => entry !== file); }
      }));
      if (chat.apk) entries.push({ name: '测试 APK · ' + chat.apk.name, remove: () => { chat.apk = null; } });
      list.replaceChildren(...entries.map(({ name, remove }) => {
        const row = element('li', undefined, 'chat-attachment');
        row.append(element('span', name), actionButton('×', '移除附件 ' + name, () => {
          remove();
          renderChatAttachments();
          byId('chat-attach').focus();
        }));
        return row;
      }));
      list.hidden = !entries.length;
    }

    function chatDocumentBody(markdown) {
      return markdown.replace(/^<!-- huahuo-chat-case-document:[^\r\n]* -->[ \t]*(?:\r?\n|$)/m, '').trimEnd();
    }

    async function copyChatDocument(markdown) {
      try {
        await navigator.clipboard.writeText(markdown);
        note('chat-note', '已复制完整 Markdown。', 'success');
      } catch {
        note('chat-note', '无法写入剪贴板。请用「下载 Markdown」保存完整文档。', 'error');
      }
    }

    function renderChatTurn(message, pinned) {
      const turn = element('article', undefined, 'chat-turn');
      const user = element('section', undefined, 'chat-user');
      user.append(element('div', ['你', localTime(message.createdAt)].join(' · '), 'chat-meta'));
      if (message.text) user.append(element('p', chatDocumentBody(message.text), 'chat-message'));
      if (message.files?.length) {
        const files = element('ul', undefined, 'chat-files');
        for (const file of message.files) {
          const row = element('li', file.name);
          if (file.message || file.status === 'warning') row.append(element('span', file.message || '附件需要核对。', 'subline'));
          files.append(row);
        }
        user.append(files);
      }
      const agent = element('section', undefined, 'chat-agent');
      const meta = element('div', undefined, 'chat-meta');
      meta.append(element('strong', 'Harness'), tag(message.document ? 'draft' : message.status));
      if (Number.isFinite(message.total) && Number.isFinite(message.finished)) {
        meta.append(element('span', message.finished + ' / ' + message.total + ' 条'));
      }
      agent.append(meta);
      if (message.reply) agent.append(element('p', message.reply, 'chat-message'));
      if (message.goalStatus && !['finished','stopping'].includes(message.goalStatus)) {
        const stop = actionButton('停止测试', '停止新操作并保留证据', async () => {
          const id = chat.id;
          const session = state.session;
          stop.disabled = true;
          try {
            const { conversation } = await api('/chat/' + encodeURIComponent(id) + '/stop', { body: { messageId: message.id } });
            if (id === chat.id && session === state.session) {
              chat.revision++;
              showConversation(conversation, true);
            }
          } catch (error) {
            if (id === chat.id && session === state.session) note('chat-note', errorMessage(error), 'error');
          } finally {
            stop.disabled = false;
          }
        });
        agent.append(stop);
      }
      if (message.screenshots?.length) {
        const evidence = element('div', undefined, 'chat-actions');
        for (const shot of message.screenshots) {
          const link = element('a', shot.label);
          link.href = apiPrefix + '/chat/' + encodeURIComponent(message.id) + '/evidence?key=' + encodeURIComponent(shot.key);
          link.target = '_blank';
          link.rel = 'noopener';
          evidence.append(link);
        }
        agent.append(evidence);
      }
      if (typeof message.document === 'string' && message.document) {
        const preview = element('pre', chatDocumentBody(message.document), 'chat-message chat-document-preview');
        preview.tabIndex = 0;
        preview.setAttribute('role', 'region');
        preview.setAttribute('aria-label', '用例文档预览');
        const actions = element('div', undefined, 'toolbar');
        actions.append(
          actionButton('复制 Markdown', '复制完整用例文档 Markdown', () => copyChatDocument(message.document)),
          actionButton('下载 Markdown', '下载完整用例文档 Markdown', () => {
            try {
              downloadMarkdown(message.document, '花火用例.md');
            } catch {
              note('chat-note', '未能下载文档。请重试或复制 Markdown。', 'error');
            }
          }),
        );
        if (message.canRunDocument === true && !pinned) {
          const confirm = actionButton('确认执行', '确认执行此用例文档', () => sendChatMessage(message.id));
          confirm.className = 'button primary chat-confirm';
          confirm.disabled = !state.authenticated || chat.sending;
          actions.prepend(confirm);
        }
        if (message.draftTarget) agent.append(element('p', message.draftTarget, 'subline'));
        agent.append(preview, actions);
      }
      if (message.cases?.length) {
        const cases = element('ul', undefined, 'chat-cases');
        cases.setAttribute('aria-label', '用例进度');
        for (const item of message.cases) {
          const row = element('li');
          row.append(tag(item.status), element('span', item.title));
          if (item.detail) row.append(element('span', item.detail, 'subline'));
          cases.append(row);
        }
        agent.append(cases);
      }
      if (message.events?.length) {
        const log = element('details', undefined, 'detail-block');
        log.open = liveChatStatuses.has(message.status) || message.status === 'failed'
          || message.events.some((event) => event.kind === 'recovery' || event.kind === 'warning');
        log.append(element('summary', '执行动态'));
        const events = element('ul', undefined, 'chat-events');
        for (const event of message.events) {
          const kind = eventKinds[event.kind] || event.kind;
          events.append(element('li', [kind, event.stepId, event.text].filter(Boolean).join(' · ')));
        }
        log.append(events);
        agent.append(log);
      }
      if (message.batchId && !message.document) {
        const actions = element('div', undefined, 'toolbar');
        actions.append(actionButton('批次详情', '查看这条消息的执行批次', () => openDetail('batch', message.batchId)));
        if (message.reportAvailable) {
          actions.append(actionButton('下载报告', '下载这条消息的 Markdown 报告', (button) => downloadReport(message.batchId, button, 'chat-note')));
        }
        if (message.status === 'needs-review') {
          actions.append(actionButton('确认恢复', '核对设备后恢复此批次', (button) => resumeBatch(message.batchId, button, 'chat-note')));
        }
        agent.append(actions);
      }
      turn.append(user, agent);
      return turn;
    }

    function renderChatNextStep(message) {
      const panel = byId('chat-next-step');
      const label = byId('chat-next-message');
      const confirm = byId('chat-confirm-draft');
      const batch = byId('chat-view-batch');
      panel.hidden = !message;
      const target = message?.canRunDocument ? message.draftTarget : '';
      const reply = [message?.reply, target].filter(Boolean).join(' · ');
      if (label.textContent !== reply) label.textContent = reply;
      confirm.dataset.draftId = message?.canRunDocument ? message.id : '';
      confirm.hidden = !confirm.dataset.draftId;
      batch.dataset.batchId = message?.batchId || '';
      batch.hidden = !batch.dataset.batchId;
    }

    byId('chat-confirm-draft').addEventListener('click', () => {
      const { draftId } = byId('chat-confirm-draft').dataset;
      if (draftId) void sendChatMessage(draftId);
    });
    byId('chat-view-batch').addEventListener('click', () => {
      const { batchId } = byId('chat-view-batch').dataset;
      if (batchId) openDetail('batch', batchId);
    });

    function showConversation(conversation, follow = false) {
      const messages = conversation?.messages || [];
      if (!follow && JSON.stringify(messages) === JSON.stringify(chat.messages)) return;
      const log = byId('chat-log');
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
      chat.messages = messages;
      const latest = messages.at(-1);
      const next = latest && !latest.batchId && ['planning', 'needs-input', 'failed'].includes(latest.status)
        ? latest : messages.findLast(message => message.document || message.batchId);
      log.replaceChildren(...messages.map(message => renderChatTurn(message, message === next)));
      if (!messages.length) {
        const empty = element('div', undefined, 'chat-empty');
        empty.append(element('h3', '想测什么？'), element('p', '可以描述测试目标，也可以批量导入带分支的 Markdown 用例。'));
        log.append(empty);
      }
      renderChatNextStep(next);
      updateChatControls();
      const progress = latest ? [tag(latest.document ? 'draft' : latest.status).textContent, Number.isFinite(latest.total) && Number.isFinite(latest.finished) ? '已完成 ' + latest.finished + ' / ' + latest.total + ' 条' : ''].filter(Boolean).join('，') : '';
      if (byId('chat-progress').textContent !== progress) byId('chat-progress').textContent = progress;
      if (follow || atBottom) log.scrollTop = log.scrollHeight;
    }

    async function refreshChat() {
      if (!state.authenticated || !chat.id || chat.inFlight) return;
      const session = state.session;
      const id = chat.id;
      const revision = chat.revision;
      chat.inFlight = true;
      try {
        const { conversation } = await api('/chat/' + encodeURIComponent(id));
        if (session === state.session && id === chat.id && revision === chat.revision) showConversation(conversation);
      } catch (error) {
        if (session !== state.session || id !== chat.id || revision !== chat.revision) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else if (error.status !== 404 && !chat.messages.length && !chat.sending) note('chat-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session && id === chat.id) chat.inFlight = false;
      }
    }

    async function encodeAttachment(file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const chunks = [];
      for (let i = 0; i < bytes.length; i += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
      }
      return { name: file.name, mimeType: file.type || 'application/octet-stream', content: btoa(chunks.join('')) };
    }

    byId('chat-attach').addEventListener('click', () => byId('chat-file-input').click());
    byId('chat-copy-prompt').addEventListener('click', async () => {
      const prompt = byId('chat-authoring-prompt');
      try {
        await navigator.clipboard.writeText(prompt.value);
      } catch {
        prompt.hidden = false;
        prompt.focus();
        prompt.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch {}
        if (!copied) {
          note('chat-note', '提示词已选中，请按 ⌘C 或 Ctrl+C 复制。');
          return;
        }
        byId('chat-copy-prompt').focus();
      }
      prompt.hidden = true;
      note('chat-note', '已复制提示词。粘贴到本地 Codex，附上素材即可生成用例文件。', 'success');
    });
    byId('chat-file-input').addEventListener('change', (event) => {
      const input = event.currentTarget;
      const messages = [];
      let total = chat.files.reduce((sum, file) => sum + file.size, 0);
      let pickedApk = false;
      for (const file of input.files) {
        if (/\.apk$/i.test(file.name)) {
          try {
            validateApk(file);
            if (byId('chat-install-mode').value) throw new Error('使用测试版本链接时无法再上传本地 APK。');
            if (pickedApk) throw new Error('每条测试任务只能选择一个 APK。');
            chat.apk = file;
            pickedApk = true;
          } catch (error) { messages.push(errorMessage(error)); }
          continue;
        }
        if (chat.files.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified)) continue;
        if (!file.size) messages.push(file.name + ' 是空文件。');
        else if (file.size > fileLimit) messages.push(file.name + ' 超过 3 MB。');
        else if (chat.files.length >= 4 || total + file.size > attachmentLimit) messages.push(file.name + ' 超出附件上限。每条最多 4 个，合计 8 MB。');
        else { chat.files.push(file); total += file.size; }
      }
      input.value = '';
      renderChatAttachments();
      note('chat-note', messages.join('\n'), messages.length ? 'error' : '');
    });

    function clearChatBuild() {
      const settings = byId('chat-build');
      for (const input of settings.querySelectorAll('input')) input.value = '';
      for (const select of settings.querySelectorAll('select')) select.selectedIndex = 0;
      settings.open = false;
      updateBuildFields('chat');
    }

    byId('chat-install-mode').addEventListener('change', () => {
      updateBuildFields('chat');
      deviceOptions();
    });

    byId('chat-new').addEventListener('click', () => {
      if (chat.sending || !state.authenticated) return;
      if ((byId('chat-text').value.trim() || chat.files.length || chat.apk || byId('chat-install-mode').value)
        && !window.confirm('清空当前草稿并开始新对话？')) return;
      rememberConversation('');
      chat.revision += 1;
      chat.inFlight = false;
      chat.pending = null;
      chat.pendingConfirmations.clear();
      chat.files = [];
      chat.apk = null;
      byId('chat-text').value = '';
      clearChatBuild();
      deviceOptions();
      renderChatAttachments();
      showConversation(null, true);
      note('chat-note', '');
      byId('chat-text').focus();
    });

    async function sendChatMessage(runDocumentFrom) {
      if (!state.authenticated || chat.sending) return;
      const confirming = Boolean(runDocumentFrom);
      if (confirming && (!chat.id || !chat.messages.some((message) => message.id === runDocumentFrom && message.canRunDocument === true))) return;
      const text = confirming ? '' : byId('chat-text').value.trim();
      const files = confirming ? [] : [...chat.files];
      const apk = confirming ? null : chat.apk;
      const deviceId = confirming ? '' : byId('chat-device').value;
      if (!confirming && !text && !files.length) {
        note('chat-note', '请输入测试要求或添加附件。', 'error');
        byId('chat-text').focus();
        return;
      }
      if (apk && state.devices.some((device) => device.id === deviceId && device.platform === 'ios')) {
        note('chat-note', 'APK 用于 Android 测试。请选择 Android 设备，或移除 APK。', 'error');
        return;
      }
      let versionConfig;
      const selectedBuild = byId('chat-install-mode').value;
      const androidBuild = !confirming && selectedBuild.startsWith('hosted:') ? selectedBuild.slice(7) : undefined;
      try {
        if (!confirming && byId('chat-install-mode').value) {
          if (apk) throw new Error('请选择一种安装方式。要使用链接，请先移除本地 APK。');
          byId('chat-build').open = true;
          versionConfig = readBuildVersion('chat');
        }
      } catch (error) {
        note('chat-note', errorMessage(error), 'error');
        return;
      }
      const previous = confirming ? chat.pendingConfirmations.get(runDocumentFrom) : chat.pending;
      const same = previous && previous.text === text && previous.deviceId === deviceId && previous.apk === apk
        && previous.androidBuild === androidBuild && JSON.stringify(previous.versionConfig) === JSON.stringify(versionConfig)
        && previous.files.length === files.length && previous.files.every((file, index) => file === files[index]);
      const messageId = same ? previous.id : crypto.randomUUID();
      const pending = { id: messageId, text, files, deviceId, apk, versionConfig, androidBuild };
      if (confirming) chat.pendingConfirmations.set(runDocumentFrom, pending);
      else chat.pending = pending;
      if (!chat.id) rememberConversation(crypto.randomUUID());
      const session = state.session;
      const id = chat.id;
      chat.revision += 1;
      chat.sending = true;
      updateChatControls();
      note('chat-note', apk ? '正在上传测试 APK…' : files.length ? '正在读取附件…' : confirming ? '正在确认执行…' : '正在发送…');
      try {
        const attachments = await Promise.all(files.map(encodeAttachment));
        const apkId = apk ? await uploadApk(apk) : undefined;
        if (session !== state.session) return;
        const { conversation } = await api('/chat/messages', {
          body: { conversationId: id, messageId, text, attachments, deviceId: deviceId || undefined, apkId, androidBuild, versionConfig, runDocumentFrom }, timeout: 60000
        });
        if (session !== state.session || id !== chat.id) return;
        chat.revision += 1;
        if (confirming) {
          chat.pendingConfirmations.delete(runDocumentFrom);
        } else {
          chat.files = [];
          chat.apk = null;
          chat.pending = null;
          byId('chat-text').value = '';
          clearChatBuild();
          deviceOptions();
          renderChatAttachments();
        }
        showConversation(conversation, true);
        note('chat-note', '');
        refresh();
      } catch (error) {
        if (session !== state.session || id !== chat.id) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else {
          if (error.status >= 400 && error.status < 500) {
            if (confirming) chat.pendingConfirmations.delete(runDocumentFrom);
            else chat.pending = null;
          }
          note('chat-note', errorMessage(error), 'error');
        }
      } finally {
        if (session === state.session && id === chat.id) {
          chat.sending = false;
          updateChatControls();
          byId(confirming ? 'chat-log' : 'chat-text').focus({ preventScroll: true });
        }
      }
    }

    byId('chat-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void sendChatMessage();
    });

    function wirelessActions(device, choice, previousMac) {
      const body = element('div', undefined, 'wireless-choice');
      const controls = element('div', undefined, 'wireless-actions');
      const hint = element('p', '', 'fleet-note');
      hint.setAttribute('role', 'status');
      const picker = element('select');
      const known = [...choice.nodes.map(n => ({ ...n, reason: 'ready' })), ...(choice.unavailableNodes || [])];
      const connectButton = (label, target, cancelExpiresAt) => actionButton(label, device.name + ' · ' + label + ' · ' + target.name, async button => {
        const session = state.session;
        picker.disabled = button.disabled = true;
        try {
          await api('/devices/' + encodeURIComponent(device.id) + '/wireless-connect', { body: { nodeId: target.id, cancelExpiresAt } });
          if (session === state.session) await refresh();
        } catch (error) {
          if (session === state.session) {
            note('device-note', errorMessage(error), 'error');
            if (error.status === 409) await refresh();
          }
        } finally {
          picker.disabled = button.disabled = false;
        }
      });
      body.append(hint, controls);
      if (choice.pending) {
        const target = known.find(n => n.id === choice.pending.nodeId) || { id: choice.pending.nodeId, name: choice.pending.nodeId };
        hint.textContent = target.reason === 'offline' ? '「' + target.name + '」已离线，可取消本次连接。'
          : '正在通过「' + target.name + '」连接，最多尝试 90 秒。';
        controls.append(connectButton('取消本次连接', target, choice.pending.expiresAt));
        return body;
      }
      const chooseMac = choice.shared && !desktopNode;
      const targets = new Map(known.map(n => [n.id, n]));
      if (chooseMac) {
        const firstTime = state.nodes.filter(n => n.online && !targets.has(n.id))
          .map(n => ({ id: n.id, name: n.name || n.id, reason: 'new' }));
        for (const n of firstTime) targets.set(n.id, n);
        picker.dataset.wirelessDevice = device.id;
        picker.setAttribute('aria-label', device.name + ' · 选择 Mac');
        hint.id = 'wireless-hint-' + device.id;
        picker.setAttribute('aria-describedby', hint.id);
        picker.append(new Option('选择要用的 Mac…', ''));
        const names = new Map();
        for (const n of targets.values()) names.set(n.name, (names.get(n.name) || 0) + 1);
        const labels = { ready: '在线', offline: '离线', manual: '在线，需手动接入', new: '在线' };
        for (const [label, macs] of [['接过这部手机', known], ['首次接入', firstTime]]) {
          const group = element('optgroup');
          group.label = label;
          for (const n of macs) {
            const name = names.get(n.name) > 1 ? n.name + ' · ' + n.id : n.name;
            group.append(new Option(name + ' · ' + labels[n.reason], n.id));
          }
          if (group.childElementCount) picker.append(group);
        }
        picker.append(new Option('使用其他 Mac…', '#other'));
        controls.append(picker);
        if (targets.has(previousMac) || previousMac === '#other') picker.value = previousMac;
      }
      const update = () => {
        controls.querySelector('button')?.remove();
        const target = chooseMac ? targets.get(picker.value) : known[0];
        if (!target && picker.value !== '#other') {
          hint.textContent = known.length && known.every(n => n.reason === 'offline') ? '接过这部手机的 Mac 目前都离线。' : '手机已离线。';
        } else if (target?.reason === 'ready') {
          hint.textContent = '请用数据线连接这台 Mac，或在同一 Wi-Fi 下无线连接。';
          controls.append(connectButton('无线连接', target));
        } else if (target?.reason === 'offline') {
          hint.textContent = '请唤醒「' + target.name + '」并打开花火 Runner。' + (chooseMac ? '也可以改选其他 Mac。' : '');
        } else {
          const mac = target ? '「' + target.name + '」' : '要用的 Mac';
          hint.textContent = target?.reason === 'manual' ? '请用数据线连接这台 Mac。如需从网页发起无线重连，请先更新 Runner。'
            : '请将手机用数据线接到' + mac + '。如要无线接入，先在那台 Mac 上完成配对。';
          controls.append(actionButton('查看接入说明', device.name + ' · 查看 Mac 接入说明', () => byId('setup-open').click()));
        }
      };
      picker.onchange = update;
      update();
      return body;
    }

    async function prepareDevice(device, owner) {
      if (!state.authenticated || !canPrepareDevice(device)) return;
      const target = deviceLabel(device);
      let prompt = '让 Mac 检查「' + target + '」能否开始测试？';
      if (device.platform === 'android' && !state.nodes.find((node) => node.id === (owner || device.nodeId))?.version) {
        prompt += ' 使用旧版 Appium 执行器时，手机可能提示安装辅助应用。';
      }
      if (!window.confirm(prompt)) return;
      const session = state.session;
      state.preparingDevices.add(device.id);
      renderDevices();
      note('device-note', '正在提交「' + target + '」的设备检查…');
      try {
        await api('/devices/' + encodeURIComponent(device.id) + '/prepare', { body: { nodeId: owner || device.nodeId } });
        if (session !== state.session) return;
        if (hasPreparation74(device)) retried74Preparations.set(device.id, owner || device.nodeId);
        state.devices = state.devices.map((item) => item.id === device.id ? { ...item, preparationPending: true } : item);
        if (filteredNode?.id === owner) filteredNode.devices = filteredNode.devices.map((item) => item.id === device.id ? { ...item, preparationPending: true } : item);
        note('device-note', '已提交设备检查，请查看「' + target + '」的状态。', 'success');
        refresh();
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else {
          const actions = {
            'Device not found': '请确认 Mac 执行器在线，等设备重新上报后再试。',
            'Device is not currently connected': '请恢复手机与 Mac 的连接，再重新检查设备。',
            'Device is not currently connected with a verified hardware identity': '请确认手机已经连接，且已允许 Mac 调试，再重新检查设备。',
            'Device is connected to more than one Runner': '请只保留手机与一台 Mac 的连接，再重新检查设备。',
            'Device is running a task': '请等待当前用例执行完毕，再重新检查设备。',
            'Device is awaiting business review': '请先在设备行核对执行结果，再重新检查设备。',
          };
          const message = errorMessage(error);
          note('device-note', Object.hasOwn(actions, message) ? actions[message] : '提交设备检查失败。' + message, 'error');
          refresh();
        }
      } finally {
        if (session === state.session) {
          state.preparingDevices.delete(device.id);
          renderDevices();
        }
      }
    }

    function actionButton(label, description, action) {
      const button = element('button', label, 'text-button');
      button.type = 'button';
      button.setAttribute('aria-label', description);
      button.addEventListener('click', () => action(button));
      return button;
    }

    function appendHandoffActions(actions, request, stepLabel, controls = [], disabled = false) {
      const add = (label, decision) => {
        const button = actionButton(label, stepLabel + ' · ' + label, () => replyHandoff(request, decision, controls));
        button.disabled = disabled || handoffs.sending.has(request.requestId);
        controls.push(button);
        actions.append(button);
      };
      for (const choice of describeHandoff(request).choices) add(choice.label, choice.decision);
    }

    function handoffOverdue(request) {
      return request.state === 'expired' || (request.state === 'waiting' && request.expiresAt <= Date.now());
    }

    function handoffStatus(request) {
      if (request.reply?.decision === 'attested') return '测试员已确认本步完成。';
      if (request.reply?.decision === 'skipped') return '测试员已跳过本步，本步未核实。';
      if (request.reply?.decision === 'stopped') return '测试员已终止本条用例。';
      if (handoffOverdue(request)) return '这条接管请求已超时，回复入口已关闭。';
      if (request.state === 'waiting') return request.reply?.decision === 'confirmed' ? '已收到确认，等待 Runner 继续。' : request.reply ? '已收到回复，等待执行器核对' : '待人工处理';
      if (request.state === 'blocked') return '这条接管请求已标记为受阻。';
      return request.challenge ? '本次人工接手已结束。原步骤的验证结果见任务记录。' : '已在手机上核对完成，可查看对应任务的进度。';
    }

    function renderHandoffs() {
      const editor = byId('field-observation');
      const caret = editor && document.activeElement === editor ? [editor.selectionStart, editor.selectionEnd] : null;
      const thread = fieldThread.data;
      const linked = handoffs.requests.find((request) => request.requestId === handoffs.link) || (!desktopNode && thread?.request);
      const requests = linked ? [linked] : [];
      const rows = requests.map((request) => {
        const row = element('article', undefined, 'summary-batch');
        const presentation = describeHandoff(request, thread?.brief?.completion, thread?.brief?.caseTitle || request.caseId);
        const stepLabel = thread?.brief?.stepNumber ? '第 ' + thread.brief.stepNumber + ' 步' : '步骤 ' + request.stepId;
        row.append(element('h3', presentation.title), element('p', presentation.instruction, 'chat-message'));
        if (presentation.completion) row.append(element('p', '完成时：' + presentation.completion));
        const device = state.devices.find((device) => device.id === request.deviceId);
        const deadline = '截止 ' + localTime(request.expiresAt);
        row.append(element('p', [presentation.caseName, stepLabel, (device && deviceLabel(device)) || request.deviceId, deadline].filter(Boolean).join(' · '), 'subline'));
        row.append(element('p', [handoffStatus(request), waitActivity(request)].filter(Boolean).join(' · '), 'subline'));
        if (request.state === 'waiting' && !handoffOverdue(request) && request.reply?.decision !== 'blocked' && request.guidance) row.append(element('p', request.guidance));
        if (thread?.observations?.length) {
          const list = element('ol', undefined, 'handoff-thread');
          list.setAttribute('aria-label', '现场反馈记录');
          for (const turn of thread.observations) {
            const entry = element('li');
            entry.append(element('p', '测试员 · ' + turn.note, 'chat-message'), element('p', '花火 · ' + turn.guidance, 'chat-message'));
            list.append(entry);
          }
          row.append(list);
        }
        const actions = element('div', undefined, 'toolbar');
        actions.append(actionButton('查看任务', '查看任务 ' + request.runId, () => openDetail('run', request.runId)));
        appendHandoffScreenshot(actions, request);
        if (request.state === 'waiting' && !handoffOverdue(request) && presentation.feedback && thread?.active !== false) {
          const label = element('label', presentation.feedback.label);
          const input = element('textarea');
          input.id = 'field-observation';
          input.rows = 2;
          input.maxLength = 400;
          input.autocomplete = 'off';
          input.spellcheck = false;
          input.placeholder = presentation.feedback.placeholder;
          input.setAttribute('aria-describedby', 'field-observation-help');
          input.value = handoffs.notes.get(request.requestId) || '';
          const send = actionButton('提交反馈', '提交反馈', () => sendObservation(request, input.value.trim()));
          const locked = fieldThread.posting || handoffs.sending.has(request.requestId);
          send.disabled = locked || !input.value.trim();
          input.disabled = locked;
          input.addEventListener('input', () => { handoffs.notes.set(request.requestId, input.value); send.disabled = !input.value.trim(); });
          label.append(input);
          const help = element('p', presentation.feedback.help, 'subline');
          help.id = 'field-observation-help';
          row.append(label, help);
          actions.prepend(send);
          appendHandoffActions(actions, request, '步骤 ' + request.stepId, [input, send], locked);
        }
        row.append(actions);
        return row;
      });
      if (handoffs.link && !linked) {
        rows.push(element('p', handoffs.loaded ? '未找到这条人工确认请求，可能已超出最近记录范围。' : '正在读取人工确认请求…', 'empty'));
      }
      byId('handoff-requests').replaceChildren(...rows);
      const nextEditor = byId('field-observation');
      if (caret && nextEditor && !nextEditor.disabled) { nextEditor.focus({ preventScroll: true }); nextEditor.setSelectionRange(...caret); }
    }

    async function refreshObservations() {
      if (!state.authenticated || !handoffs.link || byId('handoff').hidden || fieldThread.loading || fieldThread.posting) return;
      if (desktopNode && !handoffs.requests.some(h => h.requestId === handoffs.link)) return;
      const session = state.session, version = handoffs.version;
      fieldThread.loading = true;
      try {
        const data = await api('/handoffs/' + encodeURIComponent(handoffs.link) + '/observations');
        if (session !== state.session || version !== handoffs.version || fieldThread.posting) return;
        if (JSON.stringify(data) !== JSON.stringify(fieldThread.data)) { fieldThread.data = data; renderHandoffs(); }
      } catch (error) {
        if (session === state.session && error.status === 401) disconnect(errorMessage(error));
        else if (session === state.session && error.status !== 404) note('handoff-note', '暂时读不到现场记录，请刷新重试。', 'error');
      } finally { if (session === state.session) fieldThread.loading = false; }
    }

    async function sendObservation(request, message) {
      if (!message || fieldThread.posting || handoffs.sending.has(request.requestId) || handoffOverdue(request)) return;
      const session = state.session;
      const previous = fieldThread.retry;
      const turnId = previous?.note === message && previous.id === request.requestId ? previous.turnId : crypto.randomUUID();
      fieldThread.retry = { id: request.requestId, note: message, turnId };
      handoffs.version++;
      fieldThread.posting = true;
      renderHandoffs();
      note('handoff-note', '正在结合本步记录核对你的反馈…');
      try {
        const data = await api('/handoffs/' + encodeURIComponent(request.requestId) + '/observations', { body: { turnId, note: message }, timeout: 30_000 });
        if (session !== state.session) return;
        fieldThread.data = data;
        fieldThread.retry = null;
        handoffs.notes.delete(request.requestId);
        note('handoff-note', '已保存本轮现场反馈。', 'success');
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('handoff-note', error.status === 409 ? '请求状态已变化，请查看最新现场记录。' : '反馈暂未确认送达，可以重试。', 'error');
      } finally {
        if (session === state.session) {
          fieldThread.posting = false;
          renderHandoffs();
          void refreshObservations();
          void refreshHandoffs();
        }
      }
    }

    async function refreshHandoffs() {
      if (!state.authenticated || handoffs.loading || handoffs.sending.size) return;
      const session = state.session;
      const version = handoffs.version;
      handoffs.loading = true;
      try {
        const path = desktopNode ? '/desktop/nodes/' + encodeURIComponent(desktopNode) + '/handoffs' : '/handoffs';
        const { handoffs: requests } = await api(path + (handoffs.link || state.detail || activeBatchPage ? '' : '?state=waiting'));
        if (session !== state.session || version !== handoffs.version) return;
        const changed = !handoffs.loaded || JSON.stringify(requests) !== JSON.stringify(handoffs.requests);
        handoffs.loaded = true;
        handoffs.requests = requests;
        for (const cache of [handoffs.errors, handoffs.recheckTurns]) {
          for (const id of cache.keys()) if (!requests.some(h => h.requestId === id && h.state === 'waiting' && h.reply?.decision !== 'blocked')) cache.delete(id);
        }
        if (changed) { renderHandoffs(); renderOverview(); }
      } catch (error) {
        if (session !== state.session || version !== handoffs.version) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else if (handoffs.link) {
          renderHandoffs();
          note('handoff-note', errorMessage(error), 'error');
        }
      } finally {
        if (session === state.session) handoffs.loading = false;
      }
    }

    async function replyHandoff(request, decision, buttons) {
      const current = handoffs.requests.find((h) => h.requestId === request.requestId)
        || (!desktopNode && fieldThread.data?.request?.requestId === request.requestId && fieldThread.data.request);
      const recheck = decision === 'recheck';
      if (!state.authenticated || !current || current.state !== 'waiting' || handoffOverdue(current) || current.reply?.decision === 'blocked'
          || (!recheck && current.reply) || handoffs.sending.has(request.requestId)) return;
      const session = state.session;
      const turnId = recheck && (handoffs.recheckTurns.get(request.requestId) || crypto.randomUUID());
      if (recheck) handoffs.recheckTurns.set(request.requestId, turnId);
      handoffs.errors.delete(request.requestId);
      handoffs.version += 1;
      handoffs.sending.add(request.requestId);
      for (const control of buttons) control.disabled = true;
      note('handoff-note', recheck ? '正在请求 Runner 查看手机…' : '正在提交回复…');
      try {
        const path = '/handoffs/' + encodeURIComponent(request.requestId) + (recheck ? '/recheck' : '/reply');
        const { handoff, accepted } = await api(path, { body: recheck ? { turnId } : { decision } });
        if (session !== state.session) return;
        if (recheck) handoffs.recheckTurns.delete(request.requestId);
        if (fieldThread.data?.request?.requestId === request.requestId) fieldThread.data.request = handoff;
        handoffs.requests = handoffs.requests.map((item) => item.requestId === request.requestId ? handoff : item);
        renderHandoffs();
        const status = recheck && accepted ? '已请求 Runner 重新查看手机。核对到完成条件后会自动继续。'
          : accepted ? handoffStatus(handoff)
          : handoff.state === 'waiting' && !handoffOverdue(handoff) ? '已收到先前回复，本次回复未采用。'
          : handoffStatus(handoff) + ' 本次回复未采用。';
        note('handoff-note', status, accepted ? 'success' : 'error');
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else {
          handoffs.errors.set(request.requestId, errorMessage(error));
          note('handoff-note', errorMessage(error), 'error');
        }
      } finally {
        if (session === state.session) {
          handoffs.sending.delete(request.requestId);
          renderOverview();
          renderHandoffs();
          void refreshHandoffs();
        }
      }
    }

    function batchLink(text, id, report = false) {
      const link = element('a', text, 'text-button');
      link.title = text + ' · ' + id;
      link.href = '#batches/' + id + (report ? '/report' : '');
      return link;
    }
    function buildLabel(batch) {
      if (batch.hostedBuild) return batch.hostedBuild.versionName + ' (' + batch.hostedBuild.versionCode + ') · ' + batch.apkId.slice(0, 8);
      const v = batch.versionConfig;
      if (v?.installMode === 'android_oss') return v.expectedVersion + ' · ' + v.fileHash.slice(0, 8)
        + (v.delivery === 'phone' ? ' · 手机安装' : ' · Runner 安装') + (v.clearData ? ' · 安装前清空应用数据' : '');
      if (v) return v.expectedVersion + ' (' + v.expectedBuild + ')';
      return batch.apkId ? 'APK ' + batch.apkId.slice(0, 8) : '设备已安装版本';
    }
    function targetLabel(batch) {
      const device = state.devices.find((d) => d.id === batch.deviceId);
      return (device ? deviceName(device) : platformName(batch.platform)) + ' · ' + batch.deviceId.slice(0, 8);
    }
    let batchListPage = 1;
    let batchListRequest = 0;
    let batchList = null;
    let batchListPending = '';
    function resetBatchList() { batchListPage = 1; void refreshBatchList(); }
    byId('batch-query').addEventListener('input', resetBatchList);
    byId('batch-status').addEventListener('change', resetBatchList);
    byId('batch-previous').addEventListener('click', () => { batchListPage--; void refreshBatchList(); });
    byId('batch-next').addEventListener('click', () => { batchListPage++; void refreshBatchList(); });
    async function refreshBatchList() {
      if (!state.authenticated || byId('batches').hidden) return;
      const session = state.session;
      const query = new URLSearchParams({ page: String(batchListPage), q: byId('batch-query').value.trim(), status: byId('batch-status').value });
      if (desktopNode) query.set('nodeId', desktopNode);
      const key = query.toString();
      if (batchListPending === key) return;
      const request = ++batchListRequest;
      batchListPending = key;
      try {
        const result = await api('/batches?' + key);
        if (request !== batchListRequest || session !== state.session) return;
        batchListPage = result.page;
        if (JSON.stringify(batchList) !== JSON.stringify(result)) { batchList = result; renderBatches(); }
      } catch (error) {
        if (request === batchListRequest && session === state.session) {
          if (error.status === 401) disconnect(errorMessage(error)); else note('access-note', errorMessage(error), 'error');
        }
      } finally {
        if (request === batchListRequest) batchListPending = '';
      }
    }
    function renderBatches() {
      const query = byId('batch-query').value.trim();
      const status = byId('batch-status').value;
      const { batches, pages, total, matched } = batchList || { batches: [], pages: 0, total: 0, matched: 0 };
      const rows = batches.map((batch) => {
        const row = element('tr');
        const title = cell(row, element('span', batch.title, 'entity'));
        title.append(element('span', targetLabel(batch) + ' · ' + buildLabel(batch) + ' · ' + localTime(batch.createdAt), 'subline'));
        if (batch.parentBatchId) title.append(batchLink('回归自 ' + (batch.parentTitle || batch.parentBatchId), batch.parentBatchId));
        cell(row, batch.finished + ' / ' + batch.total, 'stamp');
        cell(row, tag(batch.status));
        const actions = element('div', undefined, 'toolbar');
        actions.append(
          batchLink('详情', batch.batchId), batchLink('报告', batch.batchId, true),
          actionButton('回归测试', '对 ' + batch.title + ' 发起回归测试', () => openRegression(batch))
        );
        if (batch.status === 'needs-review') {
          actions.append(actionButton('确认恢复', '确认恢复批次 ' + batch.batchId, (button) => resumeBatch(batch.batchId, button, 'access-note')));
        }
        cell(row, actions);
        return row;
      });
      byId('batch-rows').replaceChildren(...rows);
      byId('batch-list').hidden = rows.length === 0;
      byId('batch-empty').hidden = rows.length > 0;
      const loaded = state.authenticated && batchList !== null;
      byId('batch-empty').textContent = !loaded ? '正在读取批次…' : query || status ? '没有匹配的批次。可修改查询词或切换状态。' : '暂无测试批次。';
      byId('batch-count').textContent = loaded ? (query || status ? '匹配 ' + matched + ' / ' + total : '共 ' + total) + ' 个批次' : '';
      byId('batch-pagination').hidden = pages < 2;
      byId('batch-previous').disabled = batchListPage <= 1;
      byId('batch-next').disabled = batchListPage >= pages;
      byId('batch-range').textContent = pages ? '第 ' + batchListPage + ' / ' + pages + ' 页' : '';
    }

    function showSession(connected) {
      byId('session-check').hidden = true;
      byId('login-view').hidden = connected;
      byId('workbench').hidden = !connected;
      if (!connected) {
        devVersion++;
        byId('dev-detail').replaceChildren();
        byId('dev-list').replaceChildren();
        devForm.reset();
      }
      if (!connected) document.title = '登录 · 花火Harness';
      byId('refresh').disabled = !connected || state.refreshInFlight;
      byId('regression-fields').disabled = !connected || Boolean(regression?.sending);
      updateChatControls();
    }

    function updateChatControls() {
      byId('chat-fields').disabled = !state.authenticated || chat.sending;
      byId('chat-new').disabled = !state.authenticated || chat.sending;
      byId('chat-send').textContent = chat.sending ? '发送中…' : '发送';
      const deciding = chat.messages.at(-1)?.status === 'planning';
      for (const button of byId('chat').querySelectorAll('.chat-confirm')) {
        button.disabled = !state.authenticated || chat.sending || deciding;
      }
    }

    function disconnect(message = '', moveFocus = true) {
      state.session += 1;
      state.authenticated = false;
      releaseView.clear();
      byId('releases-open').hidden = true;
      deviceEvents?.close();
      deviceEvents = null;
      deviceRefresh = null;
      nodeRequest = null;
      activeBatchPage = null;
      byId('batch-page-actions').replaceChildren();
      byId('batch-page-data').replaceChildren();
      byId('batch-page-title').textContent = byId('batch-page-id').textContent = '';
      state.nodes = [];
      state.pendingConnections = [];
      state.totals = null;
      state.deviceStats = [];
      analysisFingerprint = '';
      renderAnalysis();
      state.devices = [];
      state.deviceNode = '';
      fleetFilter.platform = '';
      fleetFilter.attention = false;
      runnerExpansion.clear();
      reviewUpdates.clear();
      byId('fleet-filter-result').textContent = '';
      filteredNode = null;
      state.batches = [];
      batchList = null; batchListPending = ''; batchListRequest++;
      byId('batch-query').value = '';
      byId('batch-status').value = '';
      batchListPage = 1;
      state.runs = [];
      handoffs.requests = [];
      handoffs.notes.clear();
      handoffs.recheckTurns.clear();
      runInputDrafts.clear();
      Object.assign(fieldThread, { data: null, loading: false, posting: false, retry: null });
      handoffs.sending.clear();
      handoffs.loaded = false;
      handoffs.loading = false;
      handoffs.version += 1;
      state.preparingDevices.clear();
      state.retryingConnections.clear();
      retried74Preparations.clear();
      state.hasSnapshot = false;
      state.refreshInFlight = false;
      state.detailRequest += 1;
      state.detail = null;
      regression = null;
      handoffs.errors.clear();
      nextReleaseCheck = 0;
      releases.clear();
      byId('runner-version').textContent = '';
      for (const modal of document.querySelectorAll('dialog[open]')) modal.close();
      byId('mac-runner-installer').open = false;
      byId('mac-setup-status').textContent = '';
      rememberConversation('');
      chat.revision += 1;
      chat.sending = false;
      chat.pending = null;
      chat.pendingConfirmations.clear();
      chat.files = [];
      chat.apk = null;
      chat.inFlight = false;
      byId('chat-form').reset();
      byId('regression-form').reset();
      clearChatBuild();
      updateBuildFields('batch');
      renderChatAttachments();
      showConversation(null, true);
      if (dialog.open) dialog.close();
      showSession(false);
      byId('run-dialog-data').replaceChildren();
      byId('run-dialog-id').textContent = '';
      byId('run-dialog-refresh').disabled = false;
      note('run-dialog-note', '');
      renderDevices();
      renderBatches();
      renderHandoffs();
      renderOverview();
      byId('refresh-time').textContent = '';
      byId('refresh-time').hidden = true;
      byId('signed-in-name').textContent = '';
      loginNote.textContent = message;
      note('access-note', '');
      note('regression-note', '');
      note('device-note', '');
      note('handoff-note', '');
      note('chat-note', '');
      if (moveFocus) {
        window.scrollTo(0, 0);
        (byId('feishu-login').hidden ? byId('login-password') : byId('feishu-login')).focus({ preventScroll: true });
      }
    }

    function readDeviceSnapshot(nodeId) {
      return api('/devices' + (nodeId ? '?nodeId=' + encodeURIComponent(nodeId) : ''));
    }

    async function readSnapshot() {
      return api('/overview' + (desktopNode ? '?nodeId=' + encodeURIComponent(desktopNode) : ''));
    }

    function showDeviceSnapshot({ devices, nodes = [], pendingConnections = [] }, request, first = false) {
      // A poll may still be loading history when a more recent device read finishes.
      if (request < displayedDeviceSnapshot) return;
      displayedDeviceSnapshot = request;
      const devicesChanged = first || JSON.stringify(state.devices) !== JSON.stringify(devices);
      const nodesChanged = JSON.stringify(state.nodes) !== JSON.stringify(nodes);
      const pendingChanged = JSON.stringify(state.pendingConnections) !== JSON.stringify(pendingConnections);
      if (devicesChanged && retried74Preparations.size) {
        for (const device of devices) {
          if (device.readiness === 'ready' || (device.readiness === 'blocked' && !hasPreparation74(device))) retried74Preparations.delete(device.id);
        }
      }
      Object.assign(state, { devices, nodes, pendingConnections });
      for (const [key, update] of reviewUpdates) {
        if (update === 'acknowledged' && !devices.some(d => d.pendingReview && key === d.pendingReview.runId + '/' + d.pendingReview.updatedAt)) reviewUpdates.delete(key);
      }
      if (devicesChanged) renderDevices();
      else if (nodesChanged || pendingChanged) renderDeviceList();
    }

    async function refreshDevicesFromEvent() {
      if (!state.authenticated) return;
      void refreshFilteredNode(true);
      if (deviceRefresh) {
        deviceRefresh.pending = true;
        return;
      }
      const request = { id: ++deviceSnapshotRequest, pending: false };
      deviceRefresh = request;
      try {
        const snapshot = await readDeviceSnapshot(desktopNode);
        if (deviceRefresh === request) showDeviceSnapshot(snapshot, request.id);
      } catch (error) {
        if (deviceRefresh === request && error.status === 401) disconnect(errorMessage(error));
      } finally {
        if (deviceRefresh === request) {
          deviceRefresh = null;
          if (request.pending) void refreshDevicesFromEvent();
        }
      }
    }

    function showSnapshot(snapshot, deviceRequest) {
      const first = !state.hasSnapshot;
      const { batches, runs, totals, deviceStats } = snapshot;
      const runsChanged = first || JSON.stringify(state.runs) !== JSON.stringify(runs);
      Object.assign(state, { batches, runs, totals, deviceStats });
      state.hasSnapshot = true;
      void checkRunnerRelease();
      showDeviceSnapshot(snapshot, deviceRequest, first);
      if (runsChanged && desktopNode) renderHandoffs();
      renderOverview();
      if (!byId('analysis').hidden) renderAnalysis();
      byId('refresh-time').textContent = '更新于 ' + localTime(Date.now());
      byId('refresh-time').hidden = false;
    }

    async function refresh() {
      if (!state.authenticated) return;
      void refreshHandoffs();
      void refreshObservations();
      void refreshFilteredNode();
      void refreshBatchList();
      if (activeBatchPage) void loadBatchPage();
      if (flowDialog.open) void refreshFlow();
      if (state.refreshInFlight) return;
      const session = state.session;
      const deviceRequest = ++deviceSnapshotRequest;
      state.refreshInFlight = true;
      byId('refresh').disabled = true;
      try {
        const snapshot = await readSnapshot();
        if (session !== state.session) return;
        showSnapshot(snapshot, deviceRequest);
        note('access-note', '');
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('access-note', errorMessage(error), 'error');
      } finally {
        if (session === state.session) {
          state.refreshInFlight = false;
          byId('refresh').disabled = false;
        }
      }
    }

    const enrollmentDialog = byId('runner-enrollment');
    const enrollmentButton = byId('runner-enrollment-approve');
    function closeRunnerEnrollment() {
      const url = new URL(location.href);
      url.searchParams.delete('runnerEnrollment');
      url.searchParams.delete('apkPublisher');
      history.replaceState(null, '', url.href);
      enrollmentDialog.close();
    }
    byId('runner-enrollment-close').addEventListener('click', closeRunnerEnrollment);
    enrollmentDialog.addEventListener('cancel', (event) => { event.preventDefault(); closeRunnerEnrollment(); });
    enrollmentButton.addEventListener('click', () => showRunnerEnrollment(true));

    async function showRunnerEnrollment(approve = false) {
      const params = new URLSearchParams(location.search);
      const publisher = params.has('apkPublisher');
      const id = params.get(publisher ? 'apkPublisher' : 'runnerEnrollment');
      if (!state.authenticated || id === null) return;
      const requestKey = (publisher ? 'apk/' : 'runner/') + id;
      if (approve && (!enrollmentDialog.open || enrollmentButton.disabled || enrollmentButton.dataset.request !== requestKey)) return;
      const session = state.session;
      const status = byId('runner-enrollment-note');
      byId('runner-enrollment-title').textContent = publisher ? '授权这台 Mac 发布 APK' : '绑定 Mac Runner';
      enrollmentButton.textContent = publisher ? '允许这台 Mac 发布 APK' : '确认绑定';
      enrollmentButton.disabled = true;
      if (!approve) {
        enrollmentButton.hidden = true;
        delete enrollmentButton.dataset.request;
        byId('runner-enrollment-details').hidden = true;
        if (!enrollmentDialog.open) enrollmentDialog.showModal();
      }
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
        status.textContent = publisher ? '授权链接无效。请在这台 Mac 上重新运行发布命令。' : '绑定链接无效。请回到要接入的 Mac，重新发起绑定。';
        return;
      }
      status.textContent = publisher ? (approve ? '正在授权…' : '正在读取发布请求…') : (approve ? '正在确认绑定…' : '正在读取这台 Mac 的绑定请求…');
      try {
        const path = (publisher ? '/apk/publishers/' : '/runner/enroll/') + id;
        const info = approve ? await api(path + '/approve', {body: {}}) : await api(path);
        if (state.session !== session || !enrollmentDialog.open) return;
        if (info.requestId !== id || !info.name || !['pending', 'approved'].includes(info.status)) throw new Error();
        byId('runner-enrollment-name').textContent = info.name;
        byId('runner-enrollment-code').textContent = id.slice(0, 8);
        byId('runner-enrollment-details').hidden = false;
        const pending = info.status === 'pending';
        if (publisher) {
          status.textContent = pending ? '请核对 Mac 名称和本机显示的核对码。允许后，这台 Mac 可以用你的团队权限上传和查询 APK。' : '已授权。发布命令会自动继续。';
        } else {
          status.textContent = pending ? '请核对 Mac 名称和本机显示的请求号。确认后，这台 Mac 可以领取团队测试任务。' : '已确认绑定。回到这台 Mac，Runner 会自动完成接入。';
        }
        enrollmentButton.dataset.request = requestKey;
        enrollmentButton.disabled = enrollmentButton.hidden = !pending;
      } catch (error) {
        if (state.session !== session || !enrollmentDialog.open) return;
        enrollmentButton.hidden = true;
        if (error.status === 401) { disconnect(errorMessage(error)); return; }
        if (error.status === 410 || error.status === 404) {
          status.textContent = publisher ? '授权请求已过期。请回到 Mac 重新运行发布命令。' : '绑定请求已失效。请回到要接入的 Mac，重新发起绑定。';
        } else {
          status.textContent = publisher ? '暂时无法核实发布授权。请刷新此页重试。' : '暂时无法核实绑定状态。请刷新此页重试。';
        }
      }
    }

    async function activateSession() {
      const session = ++state.session;
      state.authenticated = true;
      await refresh();
      const info = await api('/session');
      if (session !== state.session) return;
      byId('dev-open').hidden = !info.devEnabled || Boolean(desktopNode);
      byId('releases-open').hidden = !info.promotionsEnabled || Boolean(desktopNode);
      showSession(true);
      showPage(true);
      void showRunnerEnrollment();
      if ('EventSource' in window) {
        deviceEvents = new EventSource(apiPrefix + '/devices/events');
        deviceEvents.onopen = refreshDevicesFromEvent;
        deviceEvents.onmessage = refreshDevicesFromEvent;
      }
      if (!desktopNode) refreshChat();
    }

    byId('feishu-login').addEventListener('click', rememberLoginPage);

    async function restoreSession() {
      try {
        const { authenticated, accessDenied, feishu, name, loginOrigin, ssoSignOutUrl } = await api('/session');
        if (feishu && loginOrigin && location.origin !== loginOrigin) {
          location.replace(loginOrigin + '/admin' + location.search + location.hash);
          return;
        }
        if (feishu && ssoSignOutUrl) byId('sso-switch').href = ssoSignOutUrl;
        byId('sso-switch').hidden = !feishu || !ssoSignOutUrl;
        byId('feishu-login').hidden = !feishu;
        byId('login-form').hidden = Boolean(feishu);
        byId('signed-in-name').textContent = name || '';
        if (authenticated === true) await activateSession();
        else if (authenticated === false) {
          const reason = accessDenied ? 'denied' : loginResult;
          const messages = {
            denied: '此账号没有当前环境的 Harness 登录权限。请联系花火 Auth 授权管理员。',
            failed: '登录未完成或链接已过期。请重新进入统一登录。',
            unavailable: '暂时连不上花火统一登录中心，请稍后重试。',
            limited: '登录请求较多，请稍后重试。',
            ok: '登录会话未能保存。请允许此站点使用 Cookie 后重试。',
          };
          if (feishu && !Object.hasOwn(messages, reason) && loginResult !== 'signed-out') {
            rememberLoginPage();
            location.replace(byId('feishu-login').href);
            return;
          }
          disconnect(Object.hasOwn(messages, reason) ? messages[reason] : '', false);
        }
        else throw new Error('无法确认登录状态，请重试。');
      } catch (error) {
        showSession(false);
        loginNote.textContent = errorMessage(error);
      }
    }

    byId('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const fields = byId('login-fields');
      const button = byId('login-button');
      const username = byId('login-username').value.trim();
      const password = byId('login-password');
      if (fields.disabled || state.authenticated) return;
      if (!username) {
        loginNote.textContent = '请输入用户名。';
        byId('login-username').focus();
        return;
      }
      fields.disabled = true;
      button.textContent = '正在登录…';
      loginNote.textContent = '';
      try {
        const request = api('/session/login', { body: { username, password: password.value } });
        password.value = '';
        const { authenticated } = await request;
        if (authenticated !== true) throw new Error('无法确认登录状态，请重试。');
        await activateSession();
      } catch (error) {
        const messages = {
          401: '用户名或密码错误。',
          429: '登录尝试过多，请稍后重试。',
          503: '管理员登录暂不可用，请稍后重试。',
        };
        loginNote.textContent = messages[error.status] || errorMessage(error);
      } finally {
        fields.disabled = false;
        button.textContent = '登录';
        if (!state.authenticated) password.focus({ preventScroll: true });
      }
    });

    byId('disconnect').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if (!state.authenticated || button.disabled) return;
      const session = state.session;
      const fields = byId('login-fields');
      fields.disabled = true;
      button.disabled = true;
      button.textContent = '正在退出…';
      try {
        const { authenticated } = await api('/session/logout', { body: {} });
        if (authenticated !== false) throw new Error('无法确认退出状态，请重试。');
        if (session === state.session) {
          if (!byId('feishu-login').hidden) {
            const page = new URL(location.href);
            page.searchParams.set('sso', 'signed-out');
            history.replaceState(null, '', page.href);
          }
          disconnect('', false);
        }
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect('', false);
        else note('access-note', '退出登录失败。' + errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = '退出登录';
        fields.disabled = false;
        if (!state.authenticated) {
          window.scrollTo(0, 0);
          (byId('feishu-login').hidden ? byId('login-password') : byId('feishu-login')).focus({ preventScroll: true });
        }
      }
    });
    byId('refresh').addEventListener('click', () => { refresh(); refreshChat(); });
    byId('batch-install-mode').addEventListener('change', () => {
      updateBuildFields('batch');
      deviceOptions();
    });
    updateBuildFields('batch');
    setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    setInterval(() => {
      if (!document.hidden && (chat.pending || chat.messages.some((message) => liveChatStatuses.has(message.status)))) refreshChat();
    }, 2000);

    function makeBatchId() {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      return 'batch-' + Date.now() + '-' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }

    function prepareVersionChoices(source) {
      const select = byId('batch-install-mode');
      const mode = select.value;
      select.querySelector('optgroup[data-previous]')?.remove();
      updateBuildFields('batch');
      const group = element('optgroup'); group.dataset.previous = ''; group.label = '这个应用测过的版本';
      const original = select.querySelector('[value="original"]');
      const seen = new Set(original.disabled ? [] : [buildLabel(source)]);
      for (const batch of regression.versions) {
        const label = buildLabel(batch);
        if (seen.has(label)) continue;
        seen.add(label);
        group.append(new Option(label, 'previous:' + batch.batchId));
      }
      if (group.childElementCount) select.insertBefore(group, select.querySelector('[value="local"]'));
      original.textContent = original.disabled ? '原构建属于迁移前的应用' : '沿用原批次 · ' + buildLabel(source);
      if (mode !== select.value) {
        deviceOptions();
        const device = byId('device');
        if (!device.value) device.value = source.deviceId;
      }
    }

    function renderRegressionSource(draft) {
      const { source, appId } = draft;
      byId('regression-source').textContent = source.title + ' · ' + platformName(source.platform) + ' · 按原顺序执行 ' + source.total + ' 条用例'
        + (appId !== source.appId ? ' · 测试应用已迁移至 ' + appId : '');
      byId('regression-source').title = source.batchId;
    }

    function openRegression(source) {
      if (!source || !state.authenticated) return;
      const modal = byId('regression-dialog');
      // Keep the form and retry ID if the operator closes and reopens this source.
      if (regression?.source.batchId !== source.batchId) {
        regression = { source, appId: source.appId, versions: [], sending: false, signature: '', id: '' };
        byId('regression-form').reset();
        byId('platform').value = source.platform;
        byId('batch-install-mode').value = (source.versionConfig || source.apkId) && !source.versionConfig?.clearData ? 'original' : '';
        prepareVersionChoices(source);
        deviceOptions();
        if ([...byId('device').options].some((o) => o.value === source.deviceId)) byId('device').value = source.deviceId;
        note('regression-note', '');
      }
      if (source.platform === 'android') void loadBuildLibrary('batch', source.appId);
      const id = source.batchId;
      renderRegressionSource(regression);
      byId('regression-fields').disabled = regression.sending;
      if (!byId('device').options.length || byId('device').options.length === 1) note('regression-note', '当前没有可选的同平台真机。请在首页检查设备状态。');
      const draft = regression;
      if (!draft.versionsLoaded && !draft.loadingVersions) {
        draft.loadingVersions = true;
        api('/batches/' + encodeURIComponent(source.batchId) + '/versions' + (desktopNode ? '?nodeId=' + encodeURIComponent(desktopNode) : '')).then(result => {
          if (draft !== regression || !state.authenticated) return;
          draft.versions = result.versions;
          draft.appId = result.appId || source.appId;
          draft.versionsLoaded = true;
          prepareVersionChoices(source);
          renderRegressionSource(draft);
        }).catch(error => {
          if (draft === regression && state.authenticated) note('regression-note', '读取历史版本失败。' + errorMessage(error), 'error');
        }).finally(() => { draft.loadingVersions = false; });
      }
      if (!modal.open) modal.showModal();
      byId('device').focus();
    }

    byId('regression-close').addEventListener('click', () => byId('regression-dialog').close());
    byId('regression-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const draft = regression;
      if (!state.authenticated || !draft || draft.sending) return;
      const session = state.session;
      const deviceId = byId('device').value;
      const mode = byId('batch-install-mode').value;
      const file = byId('batch-apk').files[0];
      const fields = byId('regression-fields');
      try {
        if (!deviceId) throw new Error('请选择一台同平台的真机。');
        const version = readBuildVersion('batch');
        if (mode === 'local') { if (!file) throw new Error('请选择测试 APK。'); validateApk(file); }
        draft.sending = fields.disabled = true;
        note('regression-note', mode === 'local' ? '正在上传测试 APK…' : '正在创建回归批次…');
        const options = mode === 'local' ? { versionMode: 'apk', apkId: await uploadApk(file) }
          : mode.startsWith('hosted:') ? { versionMode: 'hosted', androidBuild: mode.slice(7) }
          : mode.startsWith('previous:') ? { versionMode: 'previous', versionBatchId: mode.slice(9) }
          : version ? { versionMode: 'configured', versionConfig: version }
          : { versionMode: mode === 'original' ? 'original' : 'installed' };
        if (session !== state.session) return;
        const body = { deviceId, ...options };
        const signature = JSON.stringify(body);
        if (draft.signature !== signature) { draft.signature = signature; draft.id = makeBatchId(); }
        const { batch } = await api('/batches/' + encodeURIComponent(draft.source.batchId) + '/regressions', { body: { ...body, batchId: draft.id } });
        if (session !== state.session) return;
        if (draft === regression) {
          regression = null;
          if (byId('regression-dialog').open) {
            byId('regression-dialog').close();
            openDetail('batch', batch.batchId);
          }
        }
        void refresh();
      } catch (error) {
        if (session !== state.session || draft !== regression) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('regression-note', errorMessage(error), 'error');
      } finally {
        draft.sending = false;
        if (session === state.session && (!regression || draft === regression)) fields.disabled = false;
      }
    });

    function detailField(fields, label, value) {
      fields.append(element('dt', label), element('dd', value));
    }

    function addBuildVersionDetails(fields, config) {
      if (!config || !externalBuildPlatform(config.installMode)) return;
      const ios = config.installMode === 'ios_testflight';
      detailField(fields, '安装方式', ios ? '在 iPhone 通过 TestFlight 安装'
        : config.delivery === 'phone' ? '在 Android 手机上确认安装 APK' : '由 Mac 执行器安装 APK');
      detailField(fields, '预期版本', config.expectedVersion);
      if (ios) detailField(fields, '预期构建号', config.expectedBuild);
      const url = buildUrl(ios ? config.testflightUrl : config.ossUrl, config.installMode);
      if (!url) return;
      const link = element('a', ios ? '打开 TestFlight 邀请' : '打开 APK 下载链接', 'text-button');
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const value = element('dd');
      value.append(link);
      fields.append(element('dt', '安装链接'), value);
    }

    function downloadMarkdown(markdown, filename) {
      const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
      const link = element('a');
      try {
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }

    async function downloadReport(batchId, button, noteId) {
      if (!state.authenticated || button.disabled) return;
      const session = state.session;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = '下载中…';
      try {
        const markdown = await api('/batches/' + encodeURIComponent(batchId) + '/report', { text: true });
        if (session !== state.session) return;
        downloadMarkdown(markdown, batchId.replace(/[^a-zA-Z0-9_.-]/g, '-') + '.md');
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note(noteId, errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    }

    async function resumeBatch(batchId, button, noteId) {
      if (!state.authenticated || button.disabled) return;
      if (!window.confirm('已查看需要复核的步骤，确认这台设备可以接新任务？报告会保留原执行结果。')) return;
      const session = state.session;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = '正在恢复…';
      try {
        const { batch } = await api('/batches/' + encodeURIComponent(batchId) + '/resume', { body: { confirmed: true } });
        if (session !== state.session) return;
        if (batch) {
          void refreshBatchList();
        }
        refresh();
      } catch (error) {
        if (session !== state.session) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note(noteId, errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    }

    async function acknowledgeRunReview(runId, button, deviceName, reviewedAt) {
      const key = runId + '/' + reviewedAt;
      if (!state.authenticated || button.disabled || reviewUpdates.has(key)) return;
      if (!deviceName && !window.confirm('确认设备可以接后续任务？报告会保留本次执行结果。')) return;
      const session = state.session;
      const noteId = deviceName ? 'device-note' : 'run-dialog-note';
      reviewUpdates.set(key, 'sending');
      button.disabled = true;
      renderOverview();
      try {
        await api('/runs/' + encodeURIComponent(runId) + '/resume', { body: { confirmed: true, reviewedAt } });
        if (session !== state.session) return;
        reviewUpdates.set(key, 'acknowledged');
        note(noteId, (deviceName || '设备') + ' 的复核已确认，报告保留原执行结果。', 'success');
        void refreshDevicesFromEvent();
        void refresh();
        if (dialog.open && state.detail?.id === runId) loadDetail(state.detail);
      } catch (error) {
        if (session !== state.session) return;
        reviewUpdates.delete(key);
        if (error.status === 401) disconnect(errorMessage(error));
        else if (error.status === 409) {
          note(noteId, '这条复核已失效，正在更新设备状态。');
          void refreshDevicesFromEvent();
          void refresh();
        } else note(noteId, '未能提交复核。' + errorMessage(error), 'error');
      } finally {
        if (session === state.session) {
          button.disabled = reviewUpdates.has(key);
          renderOverview();
        }
      }
    }

    function diagnosticFields(diagnostic) {
      const signals = ${JSON.stringify(diagnosticSignals)};
      const stages = ${JSON.stringify(diagnosticStages)};
      const fields = element('dl');
      detailField(fields, '发生时间', localTime(diagnostic.observedAt));
      detailField(fields, '执行阶段', stages[diagnostic.stage] || diagnostic.stage);
      detailField(fields, '故障代码', diagnostic.component + ' / ' + diagnostic.code);
      if (diagnostic.signals?.length) detailField(fields, '观测记录', diagnostic.signals.map(s => signals[s] || s).join('、'));
      if (diagnostic.timeline?.length) detailField(fields, '连接时间线', diagnostic.timeline.map(e => localTime(e.at) + ' ' + signals[e.signal]).join(' · '));
      if (diagnostic.nativeErrors?.length) detailField(fields, '系统错误码', diagnostic.nativeErrors.join('、'));
      if (diagnostic.evidenceId) detailField(fields, '执行 Mac 上的取证编号', diagnostic.evidenceId);
      return fields;
    }

    function appendDiagnostic(row, diagnostic) {
      if (!diagnostic) return;
      const details = element('details');
      details.append(element('summary', '查看执行器诊断'), diagnosticFields(diagnostic));
      row.append(details);
    }

    function renderBatchDetail(batch, report) {
      const panel = byId('batch-page-data');
      const fields = element('dl');
      const status = element('dd');
      status.append(tag(batch.status));
      fields.append(element('dt', '状态'), status);
      detailField(fields, '执行设备', targetLabel(batch));
      detailField(fields, '版本选择', buildLabel(batch));
      if (batch.hostedBuild) detailField(fields, batch.androidBuild === 'latest' ? '下发时的最新版' : '版本库构建', buildLabel(batch));
      if (batch.apkId) detailField(fields, '测试 APK（SHA-256）', batch.apkId);
      if (!report) addBuildVersionDetails(fields, batch.versionConfig);
      detailField(fields, '进度', batch.finished + ' / ' + batch.total);
      detailField(fields, '创建时间', localTime(batch.createdAt));
      for (const field of batch.timing || []) detailField(fields, field.label, field.value);
      panel.replaceChildren(fields);

      const executions = element('section', undefined, 'detail-block');
      const heading = element('div', undefined, 'label-row');
      heading.append(element('h3', report ? '逐条测试结果' : '用例记录'));
      executions.append(heading);
      const entries = batch.cases || batch.runs.map((run) => ({ case: run.job, run }));
      if (entries.length) {
        const list = element('ol', undefined, 'event-list');
        for (const entry of entries) {
          const { case: testCase, run } = entry;
          const row = element('li');
          row.append(
            run ? actionButton(testCase.title || testCase.caseId, '查看任务 ' + run.job.runId, () => openDetail('run', run.job.runId))
              : element('span', testCase.title || testCase.caseId),
            document.createTextNode(' '),
            ...(run ? runTags(run) : [tag(testCase.beforeRunIssue ? 'unmapped' : 'queued')])
          );
          if (testCase.beforeRunIssue) row.append(element('span', testCase.beforeRunIssue, 'subline'));
          if (report) {
            if (entry.timing?.length) row.append(element('p', entry.timing.map(f => f.label + ' ' + f.value).join(' · '), 'subline'));
            appendFailureDiagnosis(row, entry.evidence?.diagnosis);
            for (const field of entry.evidence?.fields || []) {
              row.append(element('p', field.label + ' · ' + field.value, 'subline'));
            }
            if (run?.result?.screenshotScope) {
              const link = resultScreenshotLink(run);
              const image = element('img', undefined, 'evidence');
              image.alt = (testCase.title || testCase.caseId) + ' · 现场截图';
              image.loading = 'lazy';
              image.src = link.href;
              link.append(image);
              row.append(link);
            }
            if (run?.result?.stepId) row.append(element('p', '对应步骤 · ' + run.result.stepId, 'subline'));
            if (run?.result?.message) row.append(element('p', resultMessage(run, entry.evidence?.diagnosis)));
            if (run?.status === 'completed' && run.interruptionReason === 'lease-expired') {
              row.append(element('p', '连接中断后收到最终结果，已核对本次用例全部步骤。'));
            } else if (run?.interruptionReason) row.append(element('p', run.interruptionReason === 'build-preparation-interrupted' ? '安装准备期间设备租约到期' : '设备租约到期，用例已中断。'));
            for (const change of entry.phoneChanges || []) {
              const label = { locked: '手机已锁屏', unlocked: '手机已解锁', connected: '设备连接可用', disconnected: '设备连接中断' }[change.value];
              if (label) row.append(element('p', [localTime(change.at), label].join(' · '), 'subline'));
            }
            for (const event of entry.recoveryEvents || []) {
              if (event.kind === 'started') continue;
              row.append(element('p', [eventKinds[event.kind] || event.kind, event.stepId, event.message, event.transport && ('实际通道 · ' + (event.transport === 'wired' ? 'USB' : 'Wi-Fi'))].filter(Boolean).join(' · '), 'subline'));
              for (const field of entry.evidence?.receipts?.[event.sequence] || []) {
                row.append(element('p', field.label + ' · ' + field.value, 'subline'));
              }
              appendDiagnostic(row, event.diagnostic);
            }
            if (testCase.sourceText) {
              const source = element('details');
              source.append(element('summary', '原始用例'), element('pre', testCase.sourceText, 'report-document'));
              row.append(source);
            }
          }
          list.append(row);
        }
        executions.append(list);
      } else {
        executions.append(element('p', '暂无执行记录，下载报告可查看批次中保留的原始用例。', 'notice'));
      }
      panel.append(executions);
    }

    function recentDeviceDiagnostics(deviceId) {
      const details = element('details', undefined, 'detail-block');
      const content = element('div');
      details.append(element('summary', '这台设备最近的故障'), content);
      let fetched = false;
      details.addEventListener('toggle', async () => {
        if (!details.open || fetched) return;
        fetched = true;
        content.textContent = '正在读取故障记录…';
        try {
          const { diagnostics } = await api('/diagnostics?deviceId=' + encodeURIComponent(deviceId) + '&limit=10');
          if (!content.isConnected) return;
          if (!diagnostics.length) { content.textContent = '没有已上报的诊断记录。'; return; }
          const list = element('ol', undefined, 'event-list');
          for (const item of diagnostics) {
            const row = element('li', [localTime(item.observedAt), item.caseId, item.model, item.osVersion,
              item.runnerVersion && 'Runner ' + item.runnerVersion, failureGuidance[item.code]?.title || item.message].filter(Boolean).join(' · '));
            row.append(actionButton('查看运行', '查看运行 ' + item.runId, () => openDetail('run', item.runId)));
            list.append(row);
          }
          content.replaceChildren(list);
        } catch (error) {
          fetched = false;
          if (!content.isConnected) return;
          if (error.status === 401) disconnect(errorMessage(error));
          else content.textContent = '故障记录读取失败。再次展开可重试。';
        }
      });
      return details;
    }

    function appendFailureDiagnosis(container, diagnosis) {
      if (!diagnosis) return;
      const title = element('p');
      title.append(element('strong', diagnosis.title));
      container.append(title, element('p', diagnosis.next));
    }

    function renderRunDiagnosis(panel, run) {
      if (!run.diagnosis && !run.canAnalyzeDiagnostics) return;
      const section = element('section', undefined, 'detail-block');
      section.append(element('h3', '故障诊断'));
      appendFailureDiagnosis(section, run.diagnosis);
      if (run.canAnalyzeDiagnostics) {
        const output = element('div', undefined, 'subline');
        output.setAttribute('role', 'status');
        const button = actionButton('分析关联日志', '让现有 Agent 分析关联日志', async (trigger) => {
          if (trigger.disabled) return;
          trigger.disabled = true;
          output.textContent = '正在分析已上报的日志…';
          try {
            const { analysis } = await api('/runs/' + encodeURIComponent(run.job.runId) + '/analyze-diagnostics', { body: {} });
            output.replaceChildren(element('p', 'AI 分析 · ' + analysis.summary), element('p', '建议核对 · ' + analysis.nextCheck));
          } catch (error) {
            trigger.disabled = false;
            if (error.status === 401) disconnect(errorMessage(error));
            else output.textContent = errorMessage(error);
          }
        });
        section.append(button, output);
      }
      panel.append(section);
    }

    const runInputDrafts = new Map();

    function renderRunInputs(panel, run) {
      if (run.status !== 'running' && !run.observations?.length) return;
      const id = run.job.runId;
      const section = element('section', undefined, 'detail-block');
      section.append(element('h3', '现场补充'));
      for (const entry of run.observations || []) {
        section.append(element('p', localTime(entry.at) + ' · ' + entry.note, 'chat-message'));
      }
      if (run.status === 'running') {
        const draft = runInputDrafts.get(id) || { text: '', turnId: '', sending: false };
        const form = element('form');
        const label = element('label', '补充刚发生的事');
        const input = element('textarea');
        input.rows = 2;
        input.maxLength = 400;
        input.placeholder = '例如，我已经返回设备列表，屏幕上出现了两台同名设备。';
        input.value = draft.text;
        input.disabled = draft.sending;
        const send = element('button', '发送补充', 'button');
        send.type = 'submit';
        send.disabled = draft.sending || !input.value.trim();
        input.addEventListener('input', () => {
          draft.text = input.value;
          draft.turnId = '';
          runInputDrafts.set(id, draft);
          send.disabled = !input.value.trim();
        });
        form.addEventListener('submit', async event => {
          event.preventDefault();
          if (draft.sending || !input.value.trim()) return;
          const session = state.session;
          draft.sending = true;
          draft.turnId ||= crypto.randomUUID();
          runInputDrafts.set(id, draft);
          input.disabled = send.disabled = true;
          try {
            await api('/runs/' + encodeURIComponent(id) + '/observations', { body: { turnId: draft.turnId, note: draft.text.trim() } });
            if (session !== state.session) return;
            runInputDrafts.delete(id);
            if (dialog.open && state.detail?.id === id) await loadDetail(state.detail);
          } catch (error) {
            if (session === state.session && dialog.open && state.detail?.id === id) {
              if (error.status === 401) disconnect(errorMessage(error));
              else note('run-dialog-note', errorMessage(error), 'error');
            }
          } finally {
            draft.sending = false;
            input.disabled = send.disabled = false;
          }
        });
        label.append(input);
        form.append(label,send);
        section.append(form);
      }
      panel.append(section);
    }

    function resultScreenshotLink(run) {
      const label = run.result.screenshotScope === 'document' ? '查看公开文档长截图' : '查看现场原图';
      const link = element('a', label + ' ↗', 'text-button');
      link.href = apiPrefix + '/runs/' + encodeURIComponent(run.job.runId) + '/screenshot';
      link.target = '_blank';
      link.rel = 'noopener';
      return link;
    }

    function renderRunDetail(run) {
      const panel = byId('run-dialog-data');
      const fields = element('dl');
      const status = element('dd');
      status.append(...runTags(run));
      fields.append(element('dt', '状态'), status);
      detailField(fields, '用例', run.job.caseId + ' · v' + run.job.caseVersion);
      detailField(fields, '恢复策略', 'v' + run.job.policyVersion);
      detailField(fields, '应用', run.job.appId);
      detailField(fields, '设备', [platformName(run.job.platform), run.deviceId || run.job.deviceId].filter(Boolean).join(' · '));
      addBuildVersionDetails(fields, run.job.versionConfig);
      detailField(fields, '更新时间', localTime(run.updatedAt));
      for (const field of run.timing || []) detailField(fields, field.label, field.value);
      panel.replaceChildren(fields);

      const actions = element('div', undefined, 'toolbar');
      actions.append(actionButton('执行流程图', '查看用例执行流程图', () => openFlow(run.job.runId, null, run.job.caseId)));
      if (run.batchId) actions.append(batchLink('查看所属批次', run.batchId));
      panel.append(actions);
      const business = run.job.businessContext;
      if (business) {
        const basis = element('details', undefined, 'detail-block');
        basis.append(element('summary', '用例依据'), element('p', '目标 · ' + business.goal),
          element('p', '通过条件 · ' + business.passCondition));
        for (const rule of business.rules || []) basis.append(element('p', rule.source + ' · ' + rule.text, 'subline'));
        panel.append(basis);
      }
      renderRunInputs(panel, run);
      if (run.handoffs?.length) {
        const section = element('section', undefined, 'detail-block');
        section.append(element('h3', '人工接手记录'));
        const entries = element('ol', undefined, 'event-list');
        for (const request of run.handoffs) {
          const item = element('li');
          item.append(element('strong', '步骤 ' + request.stepId + ' · ' + challengeTitle(request)),
            element('p', request.prompt), element('p', handoffStatus(request), 'subline'), fieldLink(request, '查看现场记录'));
          appendHandoffScreenshot(item, request);
          entries.append(item);
        }
        section.append(entries);
        panel.append(section);
      }
      if (run.reviewPending && !run.batchId) {
        const review = element('section', undefined, 'detail-block');
        review.append(
          element('p', '设备已暂停接单。请查看这一步的执行记录，并核实手机当前页面能否继续测试。', 'notice'),
          actionButton('确认设备可接任务', '确认设备可以执行后续任务', (button) => acknowledgeRunReview(run.job.runId, button)),
        );
        panel.append(review);
      }
      renderRunDiagnosis(panel, run);
      if (run.result) {
        const result = element('section', undefined, 'detail-block');
        result.append(element('h3', '执行结果'), element('p', resultMessage(run), 'notice'));
        if (!run.reviewPending && ['inconclusive', 'needs-review'].includes(run.result.verdict)) {
          result.append(element('p', '无需操作。', 'subline'));
        }
        if (run.result.stepId) result.append(element('p', '相关步骤 ' + run.result.stepId, 'subline'));
        const imageData = run.result.screenshot;
        if (typeof imageData === 'string' && imageData.length <= 5500000 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(imageData)) {
          const img = element('img', undefined, 'evidence');
          const range = run.job.publicDocumentScreenshot;
          img.alt = run.result.screenshotScope === 'document' && range
            ? '公开文档正文 · 从「' + range.startText + '」到「' + range.endText + '」'
            : range ? '当前可见区域，未取得完整正文。' : '当前可见区域';
          img.src = 'data:image/png;base64,' + imageData;
          const link = resultScreenshotLink(run);
          link.append(img);
          result.append(element('p', img.alt, 'subline'), link);
        } else if (run.job.publicDocumentScreenshot) result.append(element('p', '本次未保存截图。', 'subline'));
        panel.append(result);
      }

      const events = element('section', undefined, 'detail-block');
      events.append(element('h3', '步骤记录'));
      if (run.events.length) {
        const list = element('ol', undefined, 'event-list');
        for (const event of run.events) {
          const kind = Object.hasOwn(eventKinds, event.kind) ? eventKinds[event.kind] : event.kind;
          const row = element('li', [kind, event.stepId, event.message, event.transport && ('实际通道 · ' + (event.transport === 'wired' ? 'USB' : 'Wi-Fi'))].filter(Boolean).join(' · '));
          appendDiagnostic(row, event.diagnostic);
          list.append(row);
        }
        events.append(list);
      } else events.append(element('p', '本次执行暂无步骤记录。', 'notice'));
      panel.append(events);
      if (run.deviceId) panel.append(recentDeviceDiagnostics(run.deviceId));
    }

    async function loadBatchPage(clear = false) {
      const page = activeBatchPage;
      if (!page || page.loading || !state.authenticated) return;
      page.loading = true;
      const panel = byId('batch-page-data'), actions = byId('batch-page-actions');
      if (clear) {
        page.fingerprint = null;
        panel.replaceChildren(); actions.replaceChildren();
        byId('batch-page-title').textContent = '正在读取…';
        byId('batch-page-id').textContent = page.id;
      }
      try {
        const path = '/batches/' + encodeURIComponent(page.id);
        const { batch } = await api(path + (page.report ? '?view=report' : ''));
        if (page !== activeBatchPage) return;
        if (page.loadError) {
          note('batch-page-note', '');
          page.loadError = false;
        }
        const fingerprint = JSON.stringify([batch, targetLabel(batch), (batch.children || []).map(targetLabel)]);
        if (page.fingerprint === fingerprint) return;
        byId('batch-page-title').textContent = batch.title;
        actions.replaceChildren(batchLink(page.report ? '批次详情' : '查看报告', batch.batchId, !page.report),
          actionButton('下载 Markdown', '下载此批次的 Markdown 报告', (btn) => downloadReport(batch.batchId, btn, 'batch-page-note')),
          actionButton('回归测试', '从这个批次发起回归测试', () => openRegression(batch)));
        if (batch.cases?.length) actions.prepend(actionButton('执行流程图', '查看批次执行流程图', () => openFlow(null, batch)));
        if (batch.status === 'needs-review') actions.append(actionButton('确认恢复', '核对后恢复本批次', (btn) => resumeBatch(batch.batchId, btn, 'batch-page-note')));
        renderBatchDetail(batch, page.report);
        if (batch.parentBatchId || batch.children?.length) {
          const family = element('div', undefined, 'batch-family');
          if (batch.parentBatchId) family.append(batchLink('查看父批次', batch.parentBatchId));
          for (const child of batch.children || []) family.append(batchLink('子批次 · ' + targetLabel(child) + ' · ' + localTime(child.createdAt), child.batchId));
          panel.prepend(family);
        }
        page.fingerprint = fingerprint;
        note('batch-page-note', '');
      } catch (error) {
        if (page !== activeBatchPage) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else {
          page.loadError = true;
          if (!page.fingerprint) {
            byId('batch-page-title').textContent = '暂时无法读取批次';
            actions.replaceChildren(actionButton('重试', '重新获取这个批次', () => loadBatchPage(true)));
          }
          note('batch-page-note', errorMessage(error), 'error');
        }
      } finally {
        page.loading = false;
      }
    }

    async function loadDetail(detail) {
      if (!detail) return;
      const request = ++state.detailRequest;
      byId('run-dialog-refresh').disabled = true;
      note('run-dialog-note', '正在获取详情…');
      try {
        const data = await api('/runs/' + encodeURIComponent(detail.id));
        if (request !== state.detailRequest || !dialog.open) return;
        renderRunDetail(data.run);
        note('run-dialog-note', '');
      } catch (error) {
        if (request !== state.detailRequest || !dialog.open) return;
        if (error.status === 401) disconnect(errorMessage(error));
        else note('run-dialog-note', errorMessage(error), 'error');
      } finally {
        if (request === state.detailRequest) byId('run-dialog-refresh').disabled = false;
      }
    }

    function openDetail(kind, id) {
      if (kind === 'batch') {
        for (const modal of document.querySelectorAll('dialog[open]')) modal.close();
        const target = '#batches/' + id;
        if (location.hash === target) void loadBatchPage(true); else location.hash = target;
        return;
      }
      state.detail = { kind, id };
      byId('run-dialog-title').textContent = '任务详情';
      byId('run-dialog-id').textContent = id;
      byId('run-dialog-data').replaceChildren();
      if (!dialog.open) dialog.showModal();
      else byId('run-dialog-close').focus();
      loadDetail(state.detail);
    }

    byId('run-dialog-refresh').addEventListener('click', () => loadDetail(state.detail));
    byId('run-dialog-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      state.detailRequest += 1;
      state.detail = null;
      byId('run-dialog-data').replaceChildren();
    });
    window.addEventListener('hashchange', () => {
      for (const modal of document.querySelectorAll('dialog[open]')) modal.close();
      showPage(true);
    });
    const flowLocatorText = ${locatorDisplayText.toString()};
    const flowSteps = ${flowSteps.toString()};
    ${flowScript}
    restoreSession();
  </script>
</body>
</html>`;
