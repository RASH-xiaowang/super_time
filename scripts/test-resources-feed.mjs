
import { apiAskWechat } from '../src/client/ui-wechat/src/client/pages/wechat-data/api.ts';

async function testResources() {
  console.log("Starting resource feed test...");
  try {
    // 模拟一个包含文件、图片和视频的测试问题
    const result = await apiAskWechat({
      question: "找一下刚才对话里的文件、图片和视频",
      threadKey: "test-resource-thread",
      scope: { username: "test_user" }
    });
    
    if (result && result.resources) {
      console.log(`Successfully retrieved ${result.resources.length} resources.`);
      result.resources.forEach((res, i) => {
        console.log(`Resource ${i + 1}: ${res.name} (Type: ${res.locator?.resourceKind})`);
      });
    } else {
      console.log("No resources found in the response.");
    }
  } catch (err) {
    console.error("Test failed:", err);
  }
}

testResources();
