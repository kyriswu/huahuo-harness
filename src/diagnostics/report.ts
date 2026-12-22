import type { Report, ReportInput } from './protocol.ts';

function report(confidence: Report['confidence'], title: string, explanation: string, customerReply: string, nextStep: string): Report {
  return { confidence, title, explanation, customerReply, nextStep };
}

function baseAnswer(facts: ReportInput): Report {
  const { finding, scenario, resource, clientIssue } = facts;
  const label = scenario === 'transcription' ? '转写' : scenario === 'document' ? '文档解析' : '上传';
  const saved = resource === 'linked-ready' || resource === 'ready';
  const file = saved ? '后台记录显示原文件已保存。' : '目前没有核实原文件的保存结果。';
  switch (finding) {
    case 'read-only':
      return report('needs-info', '可以查询任务状态', '排障助手只有查询权限。', '', '如需了解当前状态，请继续定位这次问题。');
    case 'choose-scenario':
      return report('needs-info', '先确认遇到的问题', '可以核对上传、录音转写和文档解析。', '请问是文件上传失败、录音没有生成文字，还是文档打不开？', '请选择需要排查的功能。');
    case 'choose-target':
      return report('needs-info', '请确认这次操作', facts.truncated ? '本次查询范围内的材料或候选记录超过了读取上限。请先核对具体时间。' : '已找到可能相关的后台记录，需要确认用户指的是哪一次操作。', '请问这次问题大约发生在几点？', '根据提交时间和文件大小确认对应记录。');
    case 'no-match':
      return report('needs-info', '暂未定位到对应记录', '在这份已登记日志对应的账号和日期内，未找到匹配的业务记录。', '我们还没有查到这次操作的最终结果。请告诉我们问题发生的大概时间。', '核对日志日期、问题时段及是否已上传对应日志。');
    case 'local-only': {
      if (clientIssue === 'microphone-denied') return report('partial', '日志中有麦克风权限异常', '手机曾记录一次缺少麦克风权限导致的录音启动失败。', '日志显示当时 App 未获得麦克风权限。请问您遇到问题是在这次录音时吗？', '请核对发生时间。需要核实后台状态时，从用户日志列表选择已登记的日志包。');
      if (clientIssue === 'upload-timeout') return report('partial', '手机曾提示上传超时', '手机当时未及时收到确认，单凭这次错误无法判断最终是否保存。', '您手机上当时出现了上传超时提示，目前还需要核对后台保存结果。', '从用户日志列表选中已登记的日志包继续核查。');
      return report('partial', '已读取附件日志', '本附件尚未绑定后台账号，诊断范围为附件中已经记录的事件。', '请补充问题发生的时间和表现。', '选择已登记的日志包以关联后台记录。');
    }
    case 'unavailable':
      return report('partial', '部分查询暂不可用', '目前缺少足以确认结果的后台证据。', '我们正在核实这次操作的结果。', '待查询恢复后重新发起排查。');
    case 'upload-ready': {
      const timeout = clientIssue === 'upload-timeout';
      return report('confirmed', '原文件已有保存记录', timeout ? '日志中有上传超时提示，已核对选定原文件及其资产的保存记录。' : '已核对对应原文件与资产的保存记录。', timeout ? '后台显示您的文件已经保存。日志里有超时提示，请保留原文件，暂时不用重复上传。' : '后台显示您的文件已经保存，可以先保留这份文件。', '如仍无法查看内容，可继续查询转写或文档解析状态。');
    }
    case 'upload-unlinked':
      return report('partial', '原文件已有记录', '已核对原文件记录，尚未核实对应资产已建立。', '后台已经查到文件保存记录，暂时还不能确认内容是否已在列表中建立。', '核对用户当时的资产创建或同步结果。');
    case 'upload-unknown':
      return report('partial', '未确认原文件目前可用', '相应原文件的状态或归属关联不完整。', '目前还不能确认这份文件是否完整保存。请先保留原文件。', '由研发核对文件确认回执和资产关联。');
    case 'processing':
      return report('confirmed', `${label}任务尚未结束`, file + ' 本次任务仍处于非终态，最终结果还未记录。', `${file}目前系统还在处理这次${label}请求，暂时没有最终结果。`, '保留原文件，结合任务阶段和日志继续观察。');
    case 'completed':
      return report('confirmed', `本次${label}已完成`, file + ' 对应任务已记录为完成，仍需核对用户设备上的显示情况。', `后台显示这次${label}已经完成。如果您仍然看不到内容，请告诉我们打开时的具体表现。`, '若用户仍遇到问题，核对客户端显示、后续处理阶段或更新时间。');
    case 'failed-compute-wait':
      return report('confirmed', '等待转写处理资源超时', file + ' 这次转写任务在等待处理资源时超时，已记录为失败。', `${file}这次系统等待转写超时，没有完成转写。请保留原文件。`, '还需要研发核对当时的排队和处理服务情况。');
    case 'failed-parser-queue':
      return report('confirmed', '等待文档解析超时', file + ' 对应解析任务在等待处理时超时。', `${file}这次系统没有及时开始解析，暂时可能无法正常预览。请保留原文件。`, '还需要研发核对当时的处理队列和服务状态。');
    case 'failed-parser-start':
      return report('confirmed', '解析服务启动超时', file + ' 对应解析任务记录了服务启动超时。', `${file}这次文档处理服务没有及时启动，请先保留这份文件。`, '按任务核对处理节点启动记录。');
    case 'failed':
      return report('confirmed', `本次${label}任务失败`, file + ' 后台记录了失败状态，现有材料尚不能确定具体根因。', `${file}这次${label}没有正常完成。我们还需要进一步核实原因。`, '研发核对对应任务的错误码和关联日志。');
    case 'cancelled':
      return report('confirmed', `本次${label}任务已取消`, '后台记录了取消状态，目前没有证据说明是谁发起的取消。', `后台显示这次${label}已取消，请先保留原文件。`, '核对取消发生时间和相同资产的后续任务。');
    case 'unknown-status':
      return report('partial', '当前处理结果尚未核实', file + ' 目前没有与该对象明确关联的完成或失败记录。', `${file}处理结果还需要进一步核实。`, '核对对应任务和客户端发生时间。');
  }
}

export function answer(facts: ReportInput): Report {
  const result = baseAnswer(facts);
  if (facts.focus === 'evidence') {
    const observed = facts.loki === 'matched' ? '已找到与本次对象关联的服务日志。'
      : facts.loki === 'no-match' ? '受限时段内没有查到可归属的服务日志。'
      : facts.loki === 'unavailable' ? '服务日志暂时无法读取。' : '';
    if (observed) return {...result, explanation: result.explanation + ' ' + observed};
  }
  if (facts.focus === 'advice' && result.confidence === 'confirmed' &&
      (facts.resource === 'linked-ready' || facts.resource === 'ready') && facts.scenario !== 'upload') {
    return {...result, explanation: '后台已有原文件保存记录。' + result.title + '。请保留文件，暂时不用重复上传。'};
  }
  return result;
}
