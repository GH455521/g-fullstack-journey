# 工具注册中心
# 它负责：
# - 保存工具名称和执行函数的映射关系。
# - 接收模型提交的工具参数。
# - 使用 Pydantic 验证参数。
# - 执行对应的工具函数。
# - 统一处理执行异常。
from collections.abc import Callable
from datetime import datetime
from typing import Any

from pydantic import BaseModel

from tools.schemas import GetCurrentTimeArgs


# =========================
# 1. 定义工具执行函数
# =========================
def get_current_time(args: GetCurrentTimeArgs) -> dict:
    """
    获取服务器当前时间。
    args：已经过 Pydantic 验证的工具参数
    return：返回工具执行结果
    """
    now = datetime.now().astimezone()

    return {
        "success": True,
        "current_time": now.isoformat(timespec="seconds"),
        "timezone": str(now.tzinfo),
    }


# =========================
# 2. 定义工具注册表
# 它建立了工具名称、参数模型、执行函数三者之间的映射。
# 以后新增工具，只需要定义对应的参数模型和执行函数，再注册进去。
# =========================
TOOL_REGISTRY: dict[str, tuple[type[BaseModel], Callable[..., Any]]] = {
    "get_current_time": (GetCurrentTimeArgs, get_current_time)
}


# =========================
# 3. 统一执行工具
# =========================
def execute_tool(tool_name: str, arguments: dict[str, Any]) -> dict:
    """
    根据工具名称执行对应函数。
    参数：
      tool_name：模型请求调用的工具名称
      arguments：模型传递的参数
    返回：
      工具执行结果
    """
    # 1. 检查工具是否存在
    tool = TOOL_REGISTRY.get(tool_name)

    if tool is None:
        return {"success": False, "error": f"不存在的工具：{tool_name}"}
    # 2. 获取参数模型和执行函数
    args_model, tool_function = tool

    try:
        # 3. 检验模型传入的参数
        # 负责参数校验。即使模型传入不合法的参数，也不会直接把未经校验的数据交给工具函数。
        validated_args = args_model.model_validate(arguments)
        # 4. 执行工具
        result = tool_function(validated_args)

        return {"success": True, "tool_name": tool_name, "result": result}
    except Exception as exc:  # noqa: BLE001
        # 5. 统一处理参数错误和执行异常
        return {"success": False, "tool_name": tool_name, "error": str(exc)}
